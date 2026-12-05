// Package receipt reads usage.receipt messages off the receipt log.
//
// The message format is packages/shared/schemas/messages/usage.receipt.json.
// This package reads that one message itself rather than depend on the
// shared module, so the indexer still builds from its own folder; a test
// checks it against the shared fixtures. What it shares with the other
// readers of messages is in package defs.
package receipt

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"strings"

	"github.com/zelenevn/probono/backend/indexer/internal/defs"
	"github.com/zelenevn/probono/backend/indexer/internal/jcs"
	"github.com/zelenevn/probono/backend/indexer/internal/mirror"
)

// Receipt is a usage.receipt as it was posted on the receipt log.
type Receipt struct {
	Topic    string
	Sequence int64
	// Consensus is the consensus time in nanoseconds since the epoch.
	Consensus int64
	// PostedBy is the account that paid for the message. The network sets
	// it; the message cannot.
	PostedBy string
	// TxID is the payment the receipt names, in the Mirror Node form with
	// the seconds written as the Mirror Node writes them.
	TxID string
	// Amount is what the receipt says was paid, in the smallest unit.
	Amount string
	// Message is the message as posted: canonical JSON, valid UTF-8.
	Message []byte
}

// From reads one message off the topic as a receipt. The error says why the
// message is not one; anyone can post to the topic, and other message types
// share it, so that is no fault of the reader's.
func From(topic string, m mirror.Message) (Receipt, error) {
	fields, err := Parse(m.Payload)
	if err != nil {
		return Receipt{}, err
	}
	return Receipt{
		Topic:     topic,
		Sequence:  m.Sequence,
		Consensus: m.Consensus,
		PostedBy:  m.Payer,
		TxID:      fields.TxID,
		Amount:    fields.Amount,
		Message:   m.Payload,
	}, nil
}

// Fields are the parts of a receipt the indexer matches on.
type Fields struct {
	TxID   string
	Amount string
}

// wire is a usage.receipt as JSON. Pointers tell a missing field from a
// zero one.
type wire struct {
	V         *json.Number `json:"v"`
	Type      *string      `json:"type"`
	GrantID   *string      `json:"grantId"`
	Provider  *string      `json:"provider"`
	TxID      *string      `json:"txId"`
	Model     *string      `json:"model"`
	ModelHash *string      `json:"modelHash"`
	Seed      *json.Number `json:"seed"`
	TokensIn  *json.Number `json:"tokensIn"`
	TokensOut *json.Number `json:"tokensOut"`
	Amount    *string      `json:"amount"`
	ReqHash   *string      `json:"reqHash"`
	ResHash   *string      `json:"resHash"`
}

// Parse checks payload by the rules every reader of the topic applies
// (packages/shared/validate.go): at most 1024 bytes of UTF-8, a usage.receipt
// by the schema, and the canonical JSON (RFC 8785) of that receipt byte for
// byte.
func Parse(payload []byte) (Fields, error) {
	var w wire
	if err := defs.Decode(payload, &w, "usage.receipt"); err != nil {
		return Fields{}, err
	}

	switch {
	case w.Type == nil || *w.Type != "usage.receipt":
		return Fields{}, errors.New("not a usage.receipt")
	case w.V == nil || *w.V != "1":
		return Fields{}, errors.New("v is not 1")
	case w.Provider == nil || w.TxID == nil || w.Model == nil || w.ModelHash == nil || w.Seed == nil ||
		w.TokensIn == nil || w.TokensOut == nil || w.Amount == nil || w.ReqHash == nil || w.ResHash == nil:
		return Fields{}, errors.New("a required field is missing")
	case w.GrantID != nil && !defs.IsID(*w.GrantID):
		return Fields{}, errors.New("malformed grant ID")
	case !defs.IsName(*w.Provider):
		return Fields{}, errors.New("provider is not an ENS name")
	case !defs.IsTxID(*w.TxID):
		return Fields{}, errors.New("malformed transaction ID")
	case !defs.IsModel(*w.Model):
		return Fields{}, errors.New("model name is empty or over 64 characters")
	case !defs.IsHash(*w.ModelHash) || !defs.IsHash(*w.ReqHash) || !defs.IsHash(*w.ResHash):
		return Fields{}, errors.New("malformed hash")
	case !defs.IsAmount(*w.Amount):
		return Fields{}, errors.New("malformed amount")
	}
	for _, n := range []json.Number{*w.Seed, *w.TokensIn, *w.TokensOut} {
		if _, ok := defs.Integer([]byte(n), 0); !ok {
			return Fields{}, errors.New("a count is not an integer from 0 to 2^53-1")
		}
	}
	if !bytes.Equal(canonical(w), payload) {
		return Fields{}, errors.New("not canonical JSON")
	}
	return Fields{TxID: mirrorTxID(*w.TxID), Amount: *w.Amount}, nil
}

// mirrorTxID writes the seconds of a schema-valid transaction ID without
// leading zeros, as the Mirror Node prints them, so it compares with a
// payment's ID as a string.
func mirrorTxID(id string) string {
	account, seconds, nanos, _ := defs.SplitTxID(id)
	seconds = strings.TrimLeft(seconds, "0")
	if seconds == "" {
		seconds = "0"
	}
	return account + "-" + seconds + "-" + nanos
}

// canonical writes a checked receipt the way the gateway does
// (backend/provider-gateway/internal/receipt): keys in the order RFC 8785
// sorts them, no whitespace, integers as plain digits.
func canonical(w wire) []byte {
	var b bytes.Buffer
	b.WriteString(`{"amount":`)
	jcs.WriteString(&b, *w.Amount)
	if w.GrantID != nil {
		b.WriteString(`,"grantId":`)
		jcs.WriteString(&b, *w.GrantID)
	}
	b.WriteString(`,"model":`)
	jcs.WriteString(&b, *w.Model)
	b.WriteString(`,"modelHash":`)
	jcs.WriteString(&b, *w.ModelHash)
	b.WriteString(`,"provider":`)
	jcs.WriteString(&b, *w.Provider)
	b.WriteString(`,"reqHash":`)
	jcs.WriteString(&b, *w.ReqHash)
	b.WriteString(`,"resHash":`)
	jcs.WriteString(&b, *w.ResHash)
	fmt.Fprintf(&b, `,"seed":%s,"tokensIn":%s,"tokensOut":%s,"txId":`, *w.Seed, *w.TokensIn, *w.TokensOut)
	jcs.WriteString(&b, *w.TxID)
	b.WriteString(`,"type":"usage.receipt","v":1}`)
	return b.Bytes()
}
