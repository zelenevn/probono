// Package receipt reads usage.receipt messages off the receipt log.
//
// The message format is packages/shared/schemas/messages/usage.receipt.json.
// This package reads that one message itself rather than depend on the
// shared module, so the indexer still builds from its own folder; a test
// checks it against the shared fixtures.
package receipt

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"regexp"
	"strconv"
	"strings"
	"unicode/utf8"

	"github.com/zelenevn/probono/backend/indexer/internal/mirror"
)

const (
	// maxMessageBytes is the size limit of one message on the topic.
	maxMessageBytes = 1024
	// maxCount is the largest integer JavaScript and Go agree on.
	maxCount = 1<<53 - 1
	// maxModelLength is the schema's limit, in code points.
	maxModelLength = 64
)

var (
	providerPattern = regexp.MustCompile(`^([a-z0-9]([a-z0-9-]*[a-z0-9])?\.)+eth$`)
	txIDPattern     = regexp.MustCompile(`^(0\.0\.[1-9][0-9]*)-([0-9]{1,19})-([0-9]{9})$`)
	grantIDPattern  = regexp.MustCompile(`^[a-z0-9-]{4,40}$`)
	amountPattern   = regexp.MustCompile(`^(0|[1-9][0-9]{0,18})$`)
	hashPattern     = regexp.MustCompile(`^[0-9a-f]{64}$`)
	countPattern    = regexp.MustCompile(`^(0|[1-9][0-9]{0,15})$`)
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
	if len(payload) > maxMessageBytes {
		return Fields{}, errors.New("over 1024 bytes")
	}
	if !utf8.Valid(payload) {
		return Fields{}, errors.New("not UTF-8")
	}
	decoder := json.NewDecoder(bytes.NewReader(payload))
	decoder.UseNumber()
	decoder.DisallowUnknownFields()
	var w wire
	if err := decoder.Decode(&w); err != nil {
		return Fields{}, errors.New("not a usage.receipt object")
	}
	if _, err := decoder.Token(); err != io.EOF {
		return Fields{}, errors.New("data after the JSON value")
	}

	switch {
	case w.Type == nil || *w.Type != "usage.receipt":
		return Fields{}, errors.New("not a usage.receipt")
	case w.V == nil || *w.V != "1":
		return Fields{}, errors.New("v is not 1")
	case w.Provider == nil || w.TxID == nil || w.Model == nil || w.ModelHash == nil || w.Seed == nil ||
		w.TokensIn == nil || w.TokensOut == nil || w.Amount == nil || w.ReqHash == nil || w.ResHash == nil:
		return Fields{}, errors.New("a required field is missing")
	case w.GrantID != nil && !grantIDPattern.MatchString(*w.GrantID):
		return Fields{}, errors.New("malformed grant ID")
	case len(*w.Provider) > 80 || !providerPattern.MatchString(*w.Provider):
		return Fields{}, errors.New("provider is not an ENS name")
	case !txIDPattern.MatchString(*w.TxID):
		return Fields{}, errors.New("malformed transaction ID")
	case *w.Model == "" || utf8.RuneCountInString(*w.Model) > maxModelLength:
		return Fields{}, errors.New("model name is empty or over 64 characters")
	case !hashPattern.MatchString(*w.ModelHash) || !hashPattern.MatchString(*w.ReqHash) || !hashPattern.MatchString(*w.ResHash):
		return Fields{}, errors.New("malformed hash")
	case !amountPattern.MatchString(*w.Amount):
		return Fields{}, errors.New("malformed amount")
	}
	for _, n := range []json.Number{*w.Seed, *w.TokensIn, *w.TokensOut} {
		if !countPattern.MatchString(string(n)) {
			return Fields{}, errors.New("a count is not a non-negative integer")
		}
		if v, err := strconv.ParseInt(string(n), 10, 64); err != nil || v > maxCount {
			return Fields{}, errors.New("a count is out of range")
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
	m := txIDPattern.FindStringSubmatch(id)
	seconds := strings.TrimLeft(m[2], "0")
	if seconds == "" {
		seconds = "0"
	}
	return m[1] + "-" + seconds + "-" + m[3]
}

// canonical writes a checked receipt the way the gateway does
// (backend/provider-gateway/internal/receipt): keys in the order RFC 8785
// sorts them, no whitespace, integers as plain digits.
func canonical(w wire) []byte {
	var b bytes.Buffer
	b.WriteString(`{"amount":`)
	writeString(&b, *w.Amount)
	if w.GrantID != nil {
		b.WriteString(`,"grantId":`)
		writeString(&b, *w.GrantID)
	}
	b.WriteString(`,"model":`)
	writeString(&b, *w.Model)
	b.WriteString(`,"modelHash":`)
	writeString(&b, *w.ModelHash)
	b.WriteString(`,"provider":`)
	writeString(&b, *w.Provider)
	b.WriteString(`,"reqHash":`)
	writeString(&b, *w.ReqHash)
	b.WriteString(`,"resHash":`)
	writeString(&b, *w.ResHash)
	fmt.Fprintf(&b, `,"seed":%s,"tokensIn":%s,"tokensOut":%s,"txId":`, *w.Seed, *w.TokensIn, *w.TokensOut)
	writeString(&b, *w.TxID)
	b.WriteString(`,"type":"usage.receipt","v":1}`)
	return b.Bytes()
}

// writeString writes a JSON string the RFC 8785 way: only the quote, the
// backslash and control characters are escaped. encoding/json also escapes
// <, > and &, which would change the bytes.
func writeString(b *bytes.Buffer, s string) {
	const hexDigits = "0123456789abcdef"
	b.WriteByte('"')
	for i := 0; i < len(s); i++ {
		switch c := s[i]; {
		case c == '"':
			b.WriteString(`\"`)
		case c == '\\':
			b.WriteString(`\\`)
		case c == '\b':
			b.WriteString(`\b`)
		case c == '\f':
			b.WriteString(`\f`)
		case c == '\n':
			b.WriteString(`\n`)
		case c == '\r':
			b.WriteString(`\r`)
		case c == '\t':
			b.WriteString(`\t`)
		case c < 0x20:
			b.WriteString(`\u00`)
			b.WriteByte(hexDigits[c>>4])
			b.WriteByte(hexDigits[c&0xf])
		default:
			b.WriteByte(c)
		}
	}
	b.WriteByte('"')
}
