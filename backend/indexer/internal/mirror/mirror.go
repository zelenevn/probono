// Package mirror reads the records that touch an account and a topic's
// messages from the Hedera Mirror Node.
package mirror

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math"
	"net/http"
	"net/url"
	"regexp"
	"strconv"
	"strings"
	"time"
)

const (
	pageSize     = 100
	maxBodyBytes = 16 << 20
)

// Transfer is one HBAR balance change, in tinybars.
type Transfer struct {
	Account string
	Amount  int64
}

// TokenTransfer is one token balance change, in the token's smallest unit.
type TokenTransfer struct {
	TokenID string
	Account string
	Amount  int64
}

// Transaction is one successful record as the Mirror Node lists it: a
// transaction someone submitted, or a child record of one, such as a
// transfer a contract made.
type Transaction struct {
	// ID is in the Mirror Node form, "shard.realm.num-seconds-nanos". A
	// child record has its parent's.
	ID string
	// Consensus is the consensus time in nanoseconds since the epoch. No two
	// records share one, so it names a record where the ID may not.
	Consensus int64
	// Type is the Mirror Node's name for the kind of transaction, such as
	// CRYPTOTRANSFER or TOKENAIRDROP.
	Type string
	// Nonce is 0 for a transaction and counts up from 1 for its child
	// records.
	Nonce int64
	// Memo is the transaction memo.
	Memo           string
	Transfers      []Transfer
	TokenTransfers []TokenTransfer
}

// Page is one page of the records that touch an account, oldest first.
type Page struct {
	Transactions []Transaction
	// Last is the consensus time the page reaches: everything up to it has
	// been read, and it is the after of the next read. It never goes back,
	// and on the last, empty page it is the after the page was read with.
	Last int64
	// More reports that the Mirror Node may have entries after this page.
	More bool
}

type Client struct {
	baseURL string
	hc      *http.Client
	// lag is how far the Mirror Node may trail consensus.
	lag time.Duration
	now func() time.Time
}

// New uses http.DefaultClient when hc is nil. lag is how far the Mirror Node
// may trail consensus.
func New(baseURL string, hc *http.Client, lag time.Duration) *Client {
	if hc == nil {
		hc = http.DefaultClient
	}
	return &Client{baseURL: strings.TrimRight(baseURL, "/"), hc: hc, lag: lag, now: time.Now}
}

// Transfers returns the next page of successful records that touch the
// account and reached consensus after the given time, oldest first. After 0
// reads from the start of the Mirror Node's history.
//
// Records of every type are read, child records too. An asset moves by more
// than a CRYPTOTRANSFER: an airdrop that settles at once, or a transfer
// through a token's ERC-20 facade or a system contract, which the ledger
// records as a child record under its parent's transaction ID. The policy
// signer counts every successful transaction of a grant's account, whatever
// its type, and the indexer reads the same. A child record is told apart
// from its parent by its consensus time.
//
// The Mirror Node searches 60 days at a time. A page that holds all of a
// stretch it searched, short or empty, names the end of the stretch, and Last
// moves there with More set.
//
// An entry that cannot be read fails the whole page, so a cursor never moves
// past something the indexer did not understand.
func (c *Client) Transfers(ctx context.Context, account string, after int64) (Page, error) {
	query := url.Values{
		"account.id": {account},
		"result":     {"success"},
		"order":      {"asc"},
		"limit":      {strconv.Itoa(pageSize)},
	}
	if after > 0 {
		query.Set("timestamp", "gt:"+FormatTimestamp(after))
	}
	body, err := c.get(ctx, "/api/v1/transactions?"+query.Encode())
	if err != nil {
		return Page{}, fmt.Errorf("mirror: transfers of %s: %w", account, err)
	}
	page, err := decodePage(body, after, c.now().Add(-c.lag))
	if err != nil {
		return Page{}, fmt.Errorf("mirror: transfers of %s: %w", account, err)
	}
	return page, nil
}

// get returns the body of a 200 answer to path.
func (c *Client) get(ctx context.Context, path string) ([]byte, error) {
	body, found, err := c.find(ctx, path)
	if err == nil && !found {
		return nil, fmt.Errorf("HTTP %d", http.StatusNotFound)
	}
	return body, err
}

// find is get for one thing that may not exist: a 404 is an answer, found
// false, not a failure. Any other status but 200 is no answer.
func (c *Client) find(ctx context.Context, path string) (body []byte, found bool, err error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, c.baseURL+path, nil)
	if err != nil {
		return nil, false, err
	}
	req.Header.Set("Accept", "application/json")
	resp, err := c.hc.Do(req)
	if err != nil {
		return nil, false, err
	}
	defer resp.Body.Close()
	switch resp.StatusCode {
	case http.StatusOK:
	case http.StatusNotFound:
		return nil, false, nil
	default:
		return nil, false, fmt.Errorf("HTTP %d", resp.StatusCode)
	}
	body, err = io.ReadAll(io.LimitReader(resp.Body, maxBodyBytes+1))
	if err != nil {
		return nil, false, err
	}
	if len(body) > maxBodyBytes {
		return nil, false, errors.New("body too large")
	}
	return body, true, nil
}

type txList struct {
	Transactions *[]txEntry `json:"transactions"`
	Links        *struct {
		Next *string `json:"next"`
	} `json:"links"`
}

// Amounts decode into int64, so a fractional, exponent or out-of-range number
// fails the decode instead of being rounded.
type txEntry struct {
	TransactionID      string `json:"transaction_id"`
	Result             string `json:"result"`
	ConsensusTimestamp string `json:"consensus_timestamp"`
	Name               string `json:"name"`
	Nonce              *int64 `json:"nonce"`
	Scheduled          *bool  `json:"scheduled"`
	// Kept raw: the Mirror Node sends null for no memo, and a missing field
	// fails the read instead of passing for one.
	MemoBase64 json.RawMessage `json:"memo_base64"`
	Transfers  []struct {
		Account string `json:"account"`
		Amount  int64  `json:"amount"`
	} `json:"transfers"`
	TokenTransfers []struct {
		TokenID string `json:"token_id"`
		Account string `json:"account"`
		Amount  int64  `json:"amount"`
	} `json:"token_transfers"`
}

var txIDPattern = regexp.MustCompile(`^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)-\d{1,19}-\d{9}$`)

// TxID reads s as a transaction ID in the Mirror Node form,
// "shard.realm.num-seconds-nanos", and returns it as the Mirror Node writes
// it: the seconds without leading zeros. ok is false when s is not one.
func TxID(s string) (id string, ok bool) {
	if !txIDPattern.MatchString(s) {
		return "", false
	}
	// The account has no dash, so the pattern leaves exactly three parts.
	parts := strings.Split(s, "-")
	seconds := strings.TrimLeft(parts[1], "0")
	if seconds == "" {
		seconds = "0"
	}
	return parts[0] + "-" + seconds + "-" + parts[2], true
}

// decodePage reads a page of records read after the given time. settled is
// the latest time up to which the Mirror Node is taken to have the whole
// ledger: now less its lag.
func decodePage(body []byte, after int64, settled time.Time) (Page, error) {
	var list txList
	if err := json.Unmarshal(body, &list); err != nil {
		return Page{}, errors.New("unexpected body")
	}
	if list.Transactions == nil || list.Links == nil {
		return Page{}, errors.New("unexpected body")
	}
	page := Page{Last: after}
	for _, entry := range *list.Transactions {
		consensus, ok := ParseTimestamp(entry.ConsensusTimestamp)
		switch {
		case !ok:
			return Page{}, errors.New("an entry has no readable consensus time")
		case consensus <= page.Last:
			// The cursor relies on this order.
			return Page{}, errors.New("entries are not in consensus order")
		case !txIDPattern.MatchString(entry.TransactionID):
			return Page{}, errors.New("an entry has no readable transaction ID")
		case entry.Name == "" || entry.Result == "":
			return Page{}, errors.New("an entry has no name or result")
		case entry.Nonce == nil || entry.Scheduled == nil:
			return Page{}, errors.New("an entry has no nonce or scheduled flag")
		case *entry.Nonce < 0 || *entry.Nonce > math.MaxInt32:
			// The ledger's nonce is an int32 that counts up from 0.
			return Page{}, errors.New("an entry has no readable nonce")
		}
		memo, err := decodeMemo(entry.MemoBase64)
		if err != nil {
			return Page{}, err
		}
		page.Last = consensus
		// The query asks for successes, and the Mirror Node counts a few
		// other results as one. Only SUCCESS is a record of what happened.
		// An executed scheduled transaction is kept like any other: it
		// has its own consensus time, apart from its schedule's record,
		// whose transaction ID it shares.
		if entry.Result != "SUCCESS" {
			continue
		}
		tx := Transaction{ID: entry.TransactionID, Consensus: consensus, Type: entry.Name, Nonce: *entry.Nonce, Memo: memo}
		for _, t := range entry.Transfers {
			tx.Transfers = append(tx.Transfers, Transfer{Account: t.Account, Amount: t.Amount})
		}
		for _, t := range entry.TokenTransfers {
			tx.TokenTransfers = append(tx.TokenTransfers, TokenTransfer{TokenID: t.TokenID, Account: t.Account, Amount: t.Amount})
		}
		page.Transactions = append(page.Transactions, tx)
	}
	if list.Links.Next == nil {
		return page, nil
	}

	// The next link says where the Mirror Node would go on from.
	next, ok := nextAfter(*list.Links.Next)
	switch {
	case !ok:
		return Page{}, errors.New("the next link has no readable timestamp")
	case next == page.Last && len(*list.Transactions) > 0:
		// The page is full; the rest follows its last entry.
		page.More = true
		return page, nil
	case next <= page.Last:
		// The reader would read entries twice, or ask for this page forever.
		return Page{}, errors.New("the next link does not move forward")
	case len(*list.Transactions) >= pageSize:
		// A full page goes on from its last entry; past it, entries would be
		// skipped.
		return Page{}, errors.New("the next link of a full page skips entries")
	}
	// The page holds all of the stretch the Mirror Node searched, and the
	// link names the stretch's end. The end comes from the Mirror Node's
	// clock, not from what it has taken in, so the cursor moves there only
	// once the end has settled. Until then the page is the end of the data
	// for now, and a later read searches from its last entry again.
	if next > settled.UnixNano() {
		return page, nil
	}
	page.Last, page.More = next, true
	return page, nil
}

// decodeMemo reads an entry's memo_base64: "" when it is null.
func decodeMemo(raw json.RawMessage) (string, error) {
	var encoded *string
	if nullable(raw, &encoded) != nil {
		return "", errors.New("an entry has no readable memo")
	}
	if encoded == nil {
		return "", nil
	}
	memo, err := base64.StdEncoding.DecodeString(*encoded)
	if err != nil {
		return "", errors.New("a memo is not base64")
	}
	return string(memo), nil
}

// Message is one message on an HCS topic.
type Message struct {
	Sequence int64
	// Consensus is the consensus time in nanoseconds since the epoch.
	Consensus int64
	// Payer is the account that paid for the message. The network sets it,
	// so it says who posted the message, whatever the message claims.
	Payer   string
	Payload []byte
}

// MessagePage is one page of a topic's messages, in sequence order.
type MessagePage struct {
	Messages []Message
	// Last is the sequence number of the last message on the page and the
	// after of the next read. On an empty page it is the after the page was
	// read with.
	Last int64
	// More reports that the Mirror Node may have messages after this page.
	More bool
}

// Messages returns the next page of the topic's messages after the given
// sequence number, in order. After 0 reads from the first message.
//
// Everything the Mirror Node says about a message is checked, its payload is
// not: anyone can post to a topic, so the payload is the reader's to judge. A
// page with a gap in the sequence numbers or an entry that cannot be read
// fails as a whole, so a cursor never moves past a message that was not seen.
func (c *Client) Messages(ctx context.Context, topic string, after int64) (MessagePage, error) {
	query := url.Values{
		"order": {"asc"},
		"limit": {strconv.Itoa(pageSize)},
	}
	// The Mirror Node refuses gt:0; no bound reads from the first message.
	if after > 0 {
		query.Set("sequencenumber", "gt:"+strconv.FormatInt(after, 10))
	}
	body, err := c.get(ctx, "/api/v1/topics/"+url.PathEscape(topic)+"/messages?"+query.Encode())
	if err != nil {
		return MessagePage{}, fmt.Errorf("mirror: messages of %s: %w", topic, err)
	}
	page, err := decodeMessages(body, topic, after)
	if err != nil {
		return MessagePage{}, fmt.Errorf("mirror: messages of %s: %w", topic, err)
	}
	return page, nil
}

type messageList struct {
	Messages *[]messageEntry `json:"messages"`
	Links    *struct {
		Next *string `json:"next"`
	} `json:"links"`
}

type messageEntry struct {
	SequenceNumber     *int64  `json:"sequence_number"`
	ConsensusTimestamp string  `json:"consensus_timestamp"`
	PayerAccountID     string  `json:"payer_account_id"`
	TopicID            string  `json:"topic_id"`
	Message            *string `json:"message"`
}

var entityPattern = regexp.MustCompile(`^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$`)

func decodeMessages(body []byte, topic string, after int64) (MessagePage, error) {
	var list messageList
	if err := json.Unmarshal(body, &list); err != nil {
		return MessagePage{}, errors.New("unexpected body")
	}
	if list.Messages == nil || list.Links == nil {
		return MessagePage{}, errors.New("unexpected body")
	}
	page := MessagePage{Last: after}
	var last int64
	for _, entry := range *list.Messages {
		consensus, ok := ParseTimestamp(entry.ConsensusTimestamp)
		switch {
		case entry.SequenceNumber == nil || *entry.SequenceNumber != page.Last+1:
			// The cursor relies on every message being seen once, in order.
			return MessagePage{}, fmt.Errorf("expected sequence number %d", page.Last+1)
		case entry.TopicID != topic:
			return MessagePage{}, errors.New("an entry belongs to another topic")
		case !ok:
			return MessagePage{}, errors.New("an entry has no readable consensus time")
		case consensus <= last:
			return MessagePage{}, errors.New("entries are not in consensus order")
		case !entityPattern.MatchString(entry.PayerAccountID):
			return MessagePage{}, errors.New("an entry has no readable payer")
		case entry.Message == nil:
			return MessagePage{}, errors.New("an entry has no message")
		}
		payload, err := base64.StdEncoding.DecodeString(*entry.Message)
		if err != nil {
			return MessagePage{}, errors.New("a message is not base64")
		}
		// A part of a chunked message is read like any other message, as
		// the shared readers do (packages/shared/mirror.go).
		page.Messages = append(page.Messages, Message{
			Sequence:  page.Last + 1,
			Consensus: consensus,
			Payer:     entry.PayerAccountID,
			Payload:   payload,
		})
		page.Last++
		last = consensus
	}
	if list.Links.Next == nil {
		return page, nil
	}
	// The next request is built from the cursor, not from the link. A link
	// after an empty page would have the reader ask for the same page forever
	// and never know it reached the end.
	if len(page.Messages) == 0 {
		return MessagePage{}, errors.New("an empty page has a next link")
	}
	page.More = true
	return page, nil
}

// Ingested returns the consensus time up to which the Mirror Node has taken
// in the ledger: the end of its newest block. It takes in blocks whole and in
// order, so every transfer and message up to that time can be read from it.
func (c *Client) Ingested(ctx context.Context) (int64, error) {
	body, err := c.get(ctx, "/api/v1/blocks?order=desc&limit=1")
	if err != nil {
		return 0, fmt.Errorf("mirror: newest block: %w", err)
	}
	var list struct {
		Blocks []struct {
			Timestamp struct {
				To string `json:"to"`
			} `json:"timestamp"`
		} `json:"blocks"`
	}
	if err := json.Unmarshal(body, &list); err != nil || len(list.Blocks) != 1 {
		return 0, errors.New("mirror: newest block: unexpected body")
	}
	to, ok := ParseTimestamp(list.Blocks[0].Timestamp.To)
	if !ok {
		return 0, errors.New("mirror: newest block: no readable end time")
	}
	return to, nil
}

// nextAfter reads the lower bound of a next link,
// "/api/v1/transactions?...&timestamp=gt:seconds.nanos". Only the bound is
// used: the next request is built from it, not from the link.
func nextAfter(link string) (int64, bool) {
	u, err := url.Parse(link)
	if err != nil {
		return 0, false
	}
	bounds := u.Query()["timestamp"]
	if len(bounds) != 1 {
		return 0, false
	}
	bound, found := strings.CutPrefix(bounds[0], "gt:")
	if !found {
		return 0, false
	}
	return ParseTimestamp(bound)
}

var timestampPattern = regexp.MustCompile(`^(\d{1,10})\.(\d{9})$`)

// ParseTimestamp reads the Mirror Node's "seconds.nanos" as nanoseconds since
// the epoch.
func ParseTimestamp(s string) (int64, bool) {
	m := timestampPattern.FindStringSubmatch(s)
	if m == nil {
		return 0, false
	}
	// Ten digits of seconds stay below the int64 range in nanoseconds only up
	// to 9223372036; anything above is not a real consensus time.
	seconds, err := strconv.ParseInt(m[1], 10, 64)
	if err != nil || seconds > 9223372035 {
		return 0, false
	}
	nanos, err := strconv.ParseInt(m[2], 10, 64)
	if err != nil {
		return 0, false
	}
	return seconds*1e9 + nanos, true
}

// FormatTimestamp is the inverse of ParseTimestamp.
func FormatTimestamp(ns int64) string {
	return fmt.Sprintf("%d.%09d", ns/1e9, ns%1e9)
}
