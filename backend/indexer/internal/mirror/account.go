package mirror

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"net/url"
	"strconv"
	"strings"
)

// ErrNoAccount is returned when the Mirror Node answers that an account does
// not exist, and for an ID no account can have.
var ErrNoAccount = errors.New("mirror: no such account")

// ErrNoCreationRecord is returned when the Mirror Node shows an account and
// the time it was created, but no record at that time. Every account created
// within its history has one there, the creation itself or the record that
// made the account on the way (a transfer to an alias, say). So this is a
// Mirror Node cluster that has not taken the record in yet: the account and
// its creation are two requests, and two clusters may answer them.
var ErrNoCreationRecord = errors.New("mirror: no record at the account's creation time")

// The largest parts of an account ID the Mirror Node stores: it packs an ID
// into 64 bits, 10 for the shard, 16 for the realm and 38 for the number.
const (
	maxShard = 1<<10 - 1
	maxRealm = 1<<16 - 1
	maxNum   = 1<<38 - 1
)

// Origin is how an account came to be, as the Mirror Node shows it.
type Origin struct {
	// Account is the account the Mirror Node answered about: the one asked
	// for, unless it read the ID as the alias or EVM address of another.
	Account string
	// Memo is the account's memo now.
	Memo string
	// Created is the consensus time of the account's creation, in
	// nanoseconds since the epoch; 0 when the Mirror Node does not know it
	// (an account from before its history begins).
	Created int64
	// CreationTxID is the successful CRYPTOCREATEACCOUNT that created the
	// account, in the Mirror Node form; "" when no such transaction did (an
	// account made by a transfer to an alias, say).
	CreationTxID string
	// Creator is the account in CreationTxID: the one that paid its fee.
	Creator string
	// CreationMemo is the memo of that transaction.
	CreationMemo string
}

// AccountOrigin reads the account and the transaction that created it. The
// account is in the form "shard.realm.num".
//
// An account the Mirror Node does not know fails with ErrNoAccount, and so
// does an ID no account can have, which it is not asked about: a part past
// the range it stores, or not an ID at all. Anyone can post a request naming
// one, and the answer would never change; the Mirror Node would refuse it
// with a 400, or read a number of 40 digits as an EVM address. An account it
// shows with no record at its creation time fails with ErrNoCreationRecord.
// Any other answer that cannot be read fails too, so a caller never takes "no
// answer" for "not created by anyone".
func (c *Client) AccountOrigin(ctx context.Context, account string) (Origin, error) {
	if !storable(account) {
		return Origin{}, fmt.Errorf("%w: %s", ErrNoAccount, account)
	}
	query := url.Values{"transactions": {"false"}}
	body, found, err := c.find(ctx, "/api/v1/accounts/"+url.PathEscape(account)+"?"+query.Encode())
	if err != nil {
		return Origin{}, fmt.Errorf("mirror: account %s: %w", account, err)
	}
	if !found {
		return Origin{}, fmt.Errorf("%w: %s", ErrNoAccount, account)
	}
	origin, created, err := decodeAccount(body)
	if err != nil {
		return Origin{}, fmt.Errorf("mirror: account %s: %w", account, err)
	}
	// What the Mirror Node shows about another account it found by the ID
	// shows nothing about who created this one; the caller sees whose it is.
	if origin.Account != account || created == "" {
		return origin, nil
	}

	// The account's creation time is the consensus time of the record that
	// made it, so asking for that time finds the record, whatever made it.
	query = url.Values{"timestamp": {created}}
	body, err = c.get(ctx, "/api/v1/transactions?"+query.Encode())
	if err != nil {
		return Origin{}, fmt.Errorf("mirror: creation of %s: %w", account, err)
	}
	origin.CreationTxID, origin.CreationMemo, err = decodeCreation(body, account, origin.Created)
	switch {
	case errors.Is(err, ErrNoCreationRecord):
		return Origin{}, fmt.Errorf("%w: %s", err, account)
	case err != nil:
		return Origin{}, fmt.Errorf("mirror: creation of %s: %w", account, err)
	}
	origin.Creator, _, _ = strings.Cut(origin.CreationTxID, "-")
	return origin, nil
}

// storable reports whether id is an account ID the Mirror Node can store:
// shard.realm.num, each part within its range.
func storable(id string) bool {
	m := entityPattern.FindStringSubmatch(id)
	if m == nil {
		return false
	}
	for i, most := range []uint64{maxShard, maxRealm, maxNum} {
		if n, err := strconv.ParseUint(m[i+1], 10, 64); err != nil || n > most {
			return false
		}
	}
	return true
}

// The fields the Mirror Node may send as null are kept raw, so that a field
// that is missing altogether fails the read instead of passing for null.
//
// Whether the account was deleted is not read: an origin is how the account
// came to be, which a later deletion does not change.
type accountBody struct {
	Account          string          `json:"account"`
	Memo             json.RawMessage `json:"memo"`
	CreatedTimestamp json.RawMessage `json:"created_timestamp"`
}

// decodeAccount reads the account the answer is about, its memo and its
// creation time as the Mirror Node wrote it, "" when the Mirror Node does not
// know it. The Mirror Node also finds an account by its alias or EVM address,
// and answers with its ID.
func decodeAccount(body []byte) (Origin, string, error) {
	var a accountBody
	if err := json.Unmarshal(body, &a); err != nil {
		return Origin{}, "", errors.New("unexpected body")
	}
	origin := Origin{Account: a.Account}
	var created *string
	switch {
	case !entityPattern.MatchString(a.Account):
		return Origin{}, "", errors.New("no readable account")
	case nullable(a.Memo, &origin.Memo) != nil:
		return Origin{}, "", errors.New("no readable memo")
	case nullable(a.CreatedTimestamp, &created) != nil:
		return Origin{}, "", errors.New("no readable creation time")
	case created == nil:
		// Mainnet's early accounts predate the Mirror Node's history, and
		// anyone may name one: it is an account nothing is known to have
		// created, not an answer to retry.
		return origin, "", nil
	}
	ns, ok := ParseTimestamp(*created)
	if !ok {
		return Origin{}, "", errors.New("no readable creation time")
	}
	origin.Created = ns
	return origin, *created, nil
}

type creationList struct {
	Transactions *[]creationEntry `json:"transactions"`
}

type creationEntry struct {
	TransactionID      string          `json:"transaction_id"`
	ConsensusTimestamp string          `json:"consensus_timestamp"`
	Name               string          `json:"name"`
	Result             string          `json:"result"`
	EntityID           json.RawMessage `json:"entity_id"`
	Nonce              *int64          `json:"nonce"`
	Scheduled          *bool           `json:"scheduled"`
	MemoBase64         json.RawMessage `json:"memo_base64"`
}

// decodeCreation finds, among the records at the account's creation time,
// the successful CRYPTOCREATEACCOUNT that made it, and returns its
// transaction ID and memo; "" when none did. No record at all is
// ErrNoCreationRecord.
func decodeCreation(body []byte, account string, created int64) (txID, memo string, err error) {
	var list creationList
	if err := json.Unmarshal(body, &list); err != nil || list.Transactions == nil {
		return "", "", errors.New("unexpected body")
	}
	if len(*list.Transactions) == 0 {
		return "", "", ErrNoCreationRecord
	}
	for _, entry := range *list.Transactions {
		consensus, ok := ParseTimestamp(entry.ConsensusTimestamp)
		var entity *string
		switch {
		case !ok || consensus != created:
			return "", "", errors.New("an entry is not at the creation time")
		case !txIDPattern.MatchString(entry.TransactionID):
			return "", "", errors.New("an entry has no readable transaction ID")
		case entry.Name == "" || entry.Result == "":
			return "", "", errors.New("an entry has no name or result")
		case entry.Nonce == nil || entry.Scheduled == nil:
			return "", "", errors.New("an entry has no nonce or scheduled flag")
		case nullable(entry.EntityID, &entity) != nil:
			return "", "", errors.New("an entry has no readable entity")
		}
		// The fee payer is read off the transaction ID. A child record
		// (nonce above 0) shares its ID with its parent, as an account made
		// by a transfer to an alias does, and an executed scheduled
		// transaction shares it with its schedule: neither was paid for by
		// the account the ID names.
		if entry.Name != "CRYPTOCREATEACCOUNT" || entry.Result != "SUCCESS" ||
			entity == nil || *entity != account || *entry.Nonce != 0 || *entry.Scheduled {
			continue
		}
		if txID != "" {
			return "", "", errors.New("two transactions created the account")
		}
		var encoded *string
		if nullable(entry.MemoBase64, &encoded) != nil {
			return "", "", errors.New("the creation has no readable memo")
		}
		if encoded != nil {
			decoded, err := base64.StdEncoding.DecodeString(*encoded)
			if err != nil {
				return "", "", errors.New("the creation's memo is not base64")
			}
			memo = string(decoded)
		}
		txID = entry.TransactionID
	}
	return txID, memo, nil
}

// nullable decodes a field the Mirror Node always sends but may send as null.
// A missing field is an error; null leaves v as it is.
func nullable(raw json.RawMessage, v any) error {
	if raw == nil {
		return errors.New("missing")
	}
	return json.Unmarshal(raw, v)
}
