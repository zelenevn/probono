// Package mirror confirms a settled payment on the Hedera Mirror Node.
//
// It is the last gate before an answer is given away, so the Mirror Node's
// response is checked strictly and anything unexpected counts as "not
// confirmed", never as confirmed.
package mirror

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"regexp"
	"strconv"
	"strings"
	"time"
)

// Errors returned by Confirm. ErrFailed and ErrMismatch are final: the
// payment will not become valid by waiting. A ctx that ends first gives an
// error wrapping both ErrNotConfirmed and ctx.Err().
var (
	ErrInvalidExpect = errors.New("mirror: invalid expectation")
	ErrFailed        = errors.New("mirror: transaction failed")
	ErrMismatch      = errors.New("mirror: transaction does not match the expected payment")
	ErrNotConfirmed  = errors.New("mirror: transaction not confirmed")
)

const (
	pollInterval = 500 * time.Millisecond
	maxBodyBytes = 1 << 20
	hbar         = "0.0.0"
	// duplicateResult is the result of a record for bytes a node had seen.
	duplicateResult = "DUPLICATE_TRANSACTION"
)

// Expect is the payment the Mirror Node must show.
type Expect struct {
	TransactionID string // "0.0.x@seconds.nanos", from SettleResult.Transaction
	PayTo         string
	Asset         string // "0.0.0" is HBAR, otherwise a token ID
	Amount        string // smallest units
	// NotBefore, when set, is the earliest consensus time accepted. A
	// transaction that reached consensus before the gateway asked for this
	// settle is an old payment presented again.
	NotBefore time.Time
}

type Client struct {
	baseURL  string
	hc       *http.Client
	interval time.Duration
}

// New uses http.DefaultClient when hc is nil.
func New(baseURL string, hc *http.Client) *Client {
	if hc == nil {
		hc = http.DefaultClient
	}
	return &Client{baseURL: strings.TrimRight(baseURL, "/"), hc: hc, interval: pollInterval}
}

// Confirm polls until the Mirror Node shows the transaction as SUCCESS with
// the expected payee credit, or ctx ends.
func (c *Client) Confirm(ctx context.Context, want Expect) error {
	id, amount, err := parseExpect(want)
	if err != nil {
		return err
	}
	url := c.baseURL + "/api/v1/transactions/" + id

	lastSeen := "no response"
	timer := time.NewTimer(0)
	defer timer.Stop()
	for {
		select {
		case <-ctx.Done():
			return fmt.Errorf("%w: %s, last seen %s: %w", ErrNotConfirmed, id, lastSeen, ctx.Err())
		case <-timer.C:
		}
		if ctx.Err() != nil {
			continue
		}
		tx, seen := c.fetch(ctx, url)
		if tx != nil {
			return check(tx, id, want, amount)
		}
		// A request cut short by ctx says nothing about the Mirror Node.
		if ctx.Err() == nil {
			lastSeen = seen
		}
		timer.Reset(c.interval)
	}
}

var (
	txIDPattern   = regexp.MustCompile(`^(\d+)\.(\d+)\.(\d+)@(\d+)\.(\d{1,9})$`)
	entityPattern = regexp.MustCompile(`^\d+\.\d+\.\d+$`)
	amountPattern = regexp.MustCompile(`^\d+$`)
	resultPattern = regexp.MustCompile(`^[A-Z0-9_]{1,64}$`)
)

// parseExpect returns the Mirror Node form of the transaction ID,
// "shard.realm.num-seconds-nanos" with nanos padded to nine digits, built from
// the parsed numbers so nothing from the raw string reaches the URL.
func parseExpect(want Expect) (string, int64, error) {
	m := txIDPattern.FindStringSubmatch(want.TransactionID)
	if m == nil {
		return "", 0, fmt.Errorf("%w: malformed transaction ID", ErrInvalidExpect)
	}
	var n [4]uint64
	for i := range n {
		if !canonical(m[i+1]) {
			return "", 0, fmt.Errorf("%w: malformed transaction ID", ErrInvalidExpect)
		}
		v, err := strconv.ParseUint(m[i+1], 10, 63)
		if err != nil {
			return "", 0, fmt.Errorf("%w: malformed transaction ID", ErrInvalidExpect)
		}
		n[i] = v
	}
	nanos, err := strconv.ParseUint(m[5], 10, 32)
	if err != nil {
		return "", 0, fmt.Errorf("%w: malformed transaction ID", ErrInvalidExpect)
	}
	if !validEntity(want.PayTo) {
		return "", 0, fmt.Errorf("%w: malformed payee", ErrInvalidExpect)
	}
	if !validEntity(want.Asset) {
		return "", 0, fmt.Errorf("%w: malformed asset", ErrInvalidExpect)
	}
	if !amountPattern.MatchString(want.Amount) {
		return "", 0, fmt.Errorf("%w: amount is not a positive integer", ErrInvalidExpect)
	}
	amount, err := strconv.ParseInt(want.Amount, 10, 64)
	if err != nil || amount <= 0 {
		return "", 0, fmt.Errorf("%w: amount is not a positive integer", ErrInvalidExpect)
	}
	return fmt.Sprintf("%d.%d.%d-%d-%09d", n[0], n[1], n[2], n[3], nanos), amount, nil
}

// validEntity requires the canonical form the Mirror Node prints, so that
// comparing account and token IDs as strings is exact.
func validEntity(s string) bool {
	if !entityPattern.MatchString(s) {
		return false
	}
	for part := range strings.SplitSeq(s, ".") {
		if !canonical(part) {
			return false
		}
		if _, err := strconv.ParseUint(part, 10, 63); err != nil {
			return false
		}
	}
	return true
}

// canonical refuses leading zeros, which the Mirror Node never prints.
func canonical(digits string) bool {
	return digits == "0" || !strings.HasPrefix(digits, "0")
}

type txList struct {
	Transactions []transaction `json:"transactions"`
}

// Amounts decode into int64, so a fractional, exponent or out-of-range number
// fails the decode instead of being rounded.
type transaction struct {
	TransactionID      string          `json:"transaction_id"`
	Result             string          `json:"result"`
	ConsensusTimestamp string          `json:"consensus_timestamp"`
	Nonce              *int64          `json:"nonce"`
	Scheduled          *bool           `json:"scheduled"`
	Transfers          []transfer      `json:"transfers"`
	StakingRewards     []transfer      `json:"staking_reward_transfers"`
	TokenTransfers     []tokenTransfer `json:"token_transfers"`
}

type transfer struct {
	Account string `json:"account"`
	Amount  int64  `json:"amount"`
}

type tokenTransfer struct {
	TokenID string `json:"token_id"`
	Account string `json:"account"`
	Amount  int64  `json:"amount"`
}

// fetch returns the parent transaction, or nil and a short description of
// what was seen instead. Every failure here means "poll again".
func (c *Client) fetch(ctx context.Context, url string) (*transaction, string) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, url, nil)
	if err != nil {
		return nil, "request error"
	}
	req.Header.Set("Accept", "application/json")
	resp, err := c.hc.Do(req)
	if err != nil {
		return nil, "transport error"
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return nil, fmt.Sprintf("HTTP %d", resp.StatusCode)
	}
	body, err := io.ReadAll(io.LimitReader(resp.Body, maxBodyBytes+1))
	if err != nil {
		return nil, "HTTP 200, body read error"
	}
	if len(body) > maxBodyBytes {
		return nil, "HTTP 200, body too large"
	}
	var list txList
	if err := json.Unmarshal(body, &list); err != nil {
		return nil, "HTTP 200, unexpected body"
	}
	if len(list.Transactions) == 0 {
		return nil, "HTTP 200, no transactions"
	}
	tx, seen := parent(list.Transactions)
	if tx == nil {
		return nil, seen
	}
	return tx, ""
}

// parent picks the transaction itself among the entries for one ID: child
// transactions have a nonce above zero and a scheduled twin has scheduled
// true. A DUPLICATE_TRANSACTION record is a second submission of the same
// bytes to another node; it moved nothing and is skipped. Exactly one entry
// must qualify, and every check runs on it alone.
func parent(txs []transaction) (*transaction, string) {
	var found *transaction
	for i := range txs {
		tx := &txs[i]
		if tx.Nonce == nil || tx.Scheduled == nil || *tx.Nonce != 0 || *tx.Scheduled {
			continue
		}
		if tx.Result == duplicateResult {
			continue
		}
		if found != nil {
			return nil, "HTTP 200, several parent transactions"
		}
		found = tx
	}
	if found == nil {
		return nil, "HTTP 200, no parent transaction"
	}
	if found.TransactionID == "" || found.Result == "" {
		return nil, "HTTP 200, unexpected body"
	}
	return found, ""
}

// check compares the parent transaction with the expectation. The payee's
// credit is the sum of its entries and must equal the amount exactly. If the
// payee is also the fee payer or a node of this transaction, its HBAR net
// differs from the price; that is reported as a mismatch on purpose.
//
// A staked payee is the one exception: Hedera pays its pending staking
// reward inside whatever transaction next changes its balance, so the credit
// may exceed the price by exactly the reward listed for the payee.
func check(tx *transaction, id string, want Expect, amount int64) error {
	if tx.Result != "SUCCESS" {
		return fmt.Errorf("%w: %s result %s", ErrFailed, id, safeResult(tx.Result))
	}
	if tx.TransactionID != id {
		return fmt.Errorf("%w: %s answered with another transaction ID", ErrMismatch, id)
	}
	if !want.NotBefore.IsZero() {
		consensus, ok := parseTimestamp(tx.ConsensusTimestamp)
		if !ok {
			return fmt.Errorf("%w: %s has no readable consensus time", ErrMismatch, id)
		}
		if consensus.Before(want.NotBefore) {
			return fmt.Errorf("%w: %s reached consensus before this payment was settled", ErrMismatch, id)
		}
	}
	var credit int64
	var overflow bool
	add := func(v int64) {
		s := credit + v
		if (v > 0 && s < credit) || (v < 0 && s > credit) {
			overflow = true
		}
		credit = s
	}
	if want.Asset == hbar {
		for _, t := range tx.Transfers {
			if t.Account == want.PayTo {
				add(t.Amount)
			}
		}
	} else {
		for _, t := range tx.TokenTransfers {
			if t.TokenID == want.Asset && t.Account == want.PayTo {
				add(t.Amount)
			}
		}
	}
	if overflow {
		return fmt.Errorf("%w: %s payee credit overflows", ErrMismatch, id)
	}
	if want.Asset == hbar && credit != amount {
		var reward int64
		for _, t := range tx.StakingRewards {
			if t.Account == want.PayTo && t.Amount > 0 && t.Amount <= credit {
				reward += t.Amount
			}
		}
		if reward > 0 && credit-reward == amount {
			return nil
		}
	}
	if credit != amount {
		return fmt.Errorf("%w: %s credits the payee %d in %s, want %d", ErrMismatch, id, credit, want.Asset, amount)
	}
	return nil
}

// parseTimestamp reads the Mirror Node's "seconds.nanos".
func parseTimestamp(s string) (time.Time, bool) {
	seconds, nanos, found := strings.Cut(s, ".")
	if !found || len(nanos) != 9 {
		return time.Time{}, false
	}
	sec, err := strconv.ParseInt(seconds, 10, 64)
	if err != nil || sec < 0 {
		return time.Time{}, false
	}
	n, err := strconv.ParseUint(nanos, 10, 32)
	if err != nil {
		return time.Time{}, false
	}
	return time.Unix(sec, int64(n)), true
}

// safeResult keeps a Mirror Node result code out of the error unless it looks
// like one.
func safeResult(s string) string {
	if resultPattern.MatchString(s) {
		return s
	}
	return "(unrecognised)"
}
