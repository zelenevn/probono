// Package defs checks what the indexer's message readers share of
// packages/shared: the definitions of schemas/defs.json, and the rules every
// reader of a topic applies to a message before its schema (validate.go).
//
// The readers check messages themselves rather than depend on the shared
// module, so the indexer still builds from its own folder. Keeping what they
// share here keeps them from drifting apart; a test checks it against
// defs.json, and the readers' tests check them against the shared fixtures.
package defs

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
)

const (
	// MaxMessageBytes is the size limit of one message on a topic.
	MaxMessageBytes = 1024
	// MaxInteger is the largest integer JavaScript and Go agree on: the
	// maximum of a time and of a count.
	MaxInteger = 1<<53 - 1
	// MaxModelLength is the limit of a model name, in every message that
	// names one.
	MaxModelLength = 64
	// MaxURILength is the limit of a URI (uri).
	MaxURILength = 200
	// maxNameLength is the limit of an ENS name (agentName).
	maxNameLength = 80
)

// IDPattern is an ID, such as a grant ID (id).
const IDPattern = `^[a-z0-9-]{4,40}$`

// The patterns are defs.json's, word for word. Lengths are in code points, as
// JSON Schema counts them.
var (
	idPattern      = regexp.MustCompile(IDPattern)
	namePattern    = regexp.MustCompile(`^([a-z0-9]([a-z0-9-]*[a-z0-9])?\.)+eth$`)
	accountPattern = regexp.MustCompile(`^0\.0\.[1-9][0-9]*$`)
	amountPattern  = regexp.MustCompile(`^(0|[1-9][0-9]{0,18})$`)
	hashPattern    = regexp.MustCompile(`^[0-9a-f]{64}$`)
	txIDPattern    = regexp.MustCompile(`^0\.0\.[1-9][0-9]*-[0-9]{1,19}-[0-9]{9}$`)
	// integerPattern is a JSON integer from 0 up, written as RFC 8785 writes
	// it; 16 digits are enough for MaxInteger.
	integerPattern = regexp.MustCompile(`^(0|[1-9][0-9]{0,15})$`)
)

// Decode reads payload as one JSON value into w and refuses a field w does
// not have, or anything after the value. The size and the encoding are
// checked first, as every reader of a topic checks them before the JSON. what
// names the message in the error.
func Decode(payload []byte, w any, what string) error {
	if len(payload) > MaxMessageBytes {
		return errors.New("over 1024 bytes")
	}
	if !utf8.Valid(payload) {
		return errors.New("not UTF-8")
	}
	decoder := json.NewDecoder(bytes.NewReader(payload))
	decoder.DisallowUnknownFields()
	if err := decoder.Decode(w); err != nil {
		return fmt.Errorf("not a %s object", what)
	}
	if _, err := decoder.Token(); err != io.EOF {
		return errors.New("data after the JSON value")
	}
	return nil
}

// IsID reports whether s is an ID (id), such as a grant ID.
func IsID(s string) bool {
	return idPattern.MatchString(s)
}

// IsName reports whether s is an ENS name (agentName). The pattern allows
// ASCII only, so bytes count as code points.
func IsName(s string) bool {
	return len(s) <= maxNameLength && namePattern.MatchString(s)
}

// IsAccount reports whether s is an account ID on shard and realm 0
// (account).
func IsAccount(s string) bool {
	return accountPattern.MatchString(s)
}

// IsAmount reports whether s is an amount in the smallest unit, in decimal
// digits (amount).
func IsAmount(s string) bool {
	return amountPattern.MatchString(s)
}

// IsHash reports whether s is a SHA-256 hash in lower-case hex (hash).
func IsHash(s string) bool {
	return hashPattern.MatchString(s)
}

// IsURI reports whether s is a URI (uri): 1 to 200 code points.
func IsURI(s string) bool {
	return HasLength(s, 1, MaxURILength)
}

// IsModel reports whether s is a model name: 1 to 64 code points.
func IsModel(s string) bool {
	return HasLength(s, 1, MaxModelLength)
}

// IsTxID reports whether s is a transaction ID in the Mirror Node form
// (txId).
func IsTxID(s string) bool {
	return txIDPattern.MatchString(s)
}

// SplitTxID splits a transaction ID (txId) into its account, seconds and
// nanoseconds; ok is false when s is not one.
func SplitTxID(s string) (account, seconds, nanos string, ok bool) {
	if !IsTxID(s) {
		return "", "", "", false
	}
	// The account has no dash, so the pattern leaves exactly three parts.
	parts := strings.Split(s, "-")
	return parts[0], parts[1], parts[2], true
}

// Integer reads a JSON integer from least to MaxInteger (time, count) as it
// was written: plain digits, so a string, a fraction or an exponent is
// refused even where it names a whole number.
func Integer(raw []byte, least int64) (int64, bool) {
	if !integerPattern.Match(raw) {
		return 0, false
	}
	n, err := strconv.ParseInt(string(raw), 10, 64)
	if err != nil || n < least || n > MaxInteger {
		return 0, false
	}
	return n, true
}

// HasLength reports whether s has least to most code points, as JSON Schema
// counts a string's length.
func HasLength(s string, least, most int) bool {
	n := utf8.RuneCountInString(s)
	return n >= least && n <= most
}
