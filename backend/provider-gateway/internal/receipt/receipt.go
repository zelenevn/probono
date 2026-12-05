// Package receipt builds the usage.receipt message for a paid call and keeps
// it in a durable outbox until it is on the receipt log.
//
// The message format is packages/shared/schemas/messages/usage.receipt.json.
// This package writes that one message itself rather than depend on the
// shared module, so the gateway still builds from its own folder; a test
// checks the encoding against the shared fixtures.
package receipt

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"regexp"
	"strconv"
	"strings"
	"unicode/utf8"
)

const (
	// MaxMessageBytes is the size limit of one message on the topic.
	MaxMessageBytes = 1024
	// maxCount is the largest integer JavaScript and Go agree on.
	maxCount = 1<<53 - 1
	// maxModelLength is the schema's limit, in code points.
	maxModelLength = 64

	// UnknownModelHash stands for "no weights hash": the gateway does not
	// know what its upstream runs. Provisional; see the README.
	UnknownModelHash = "0000000000000000000000000000000000000000000000000000000000000000"
)

var (
	providerPattern = regexp.MustCompile(`^([a-z0-9]([a-z0-9-]*[a-z0-9])?\.)+eth$`)
	txIDPattern     = regexp.MustCompile(`^0\.0\.[1-9][0-9]*-[0-9]{1,19}-[0-9]{9}$`)
	sdkTxIDPattern  = regexp.MustCompile(`^(0\.0\.[1-9][0-9]*)@([0-9]{1,19})\.([0-9]{1,9})$`)
	grantIDPattern  = regexp.MustCompile(`^[a-z0-9-]{4,40}$`)
	amountPattern   = regexp.MustCompile(`^(0|[1-9][0-9]{0,18})$`)
	hashPattern     = regexp.MustCompile(`^[0-9a-f]{64}$`)
)

// IsProviderName reports whether s can be a receipt's provider: a lowercase
// ENS name ending in .eth, at most 80 characters.
func IsProviderName(s string) bool {
	return len(s) <= 80 && providerPattern.MatchString(s)
}

// MirrorTxID turns "0.0.x@seconds.nanos" into the Mirror Node form
// "0.0.x-seconds-nanos" with the nanos padded to nine digits, which is how a
// receipt names its payment.
func MirrorTxID(id string) (string, bool) {
	m := sdkTxIDPattern.FindStringSubmatch(id)
	if m == nil {
		return "", false
	}
	seconds := strings.TrimLeft(m[2], "0")
	if seconds == "" {
		seconds = "0"
	}
	nanos, err := strconv.ParseUint(m[3], 10, 32)
	if err != nil {
		return "", false
	}
	return fmt.Sprintf("%s-%s-%09d", m[1], seconds, nanos), true
}

// Receipt is one usage.receipt message.
type Receipt struct {
	GrantID   string // optional
	Provider  string
	TxID      string // the payment, in the Mirror Node form
	Model     string
	ModelHash string
	Seed      int64
	TokensIn  int64
	TokensOut int64
	Amount    string
	ReqHash   string
	ResHash   string
}

// Encode checks the receipt against the schema and returns its canonical
// JSON (RFC 8785), the exact bytes that go on the topic.
func (r Receipt) Encode() ([]byte, error) {
	switch {
	case r.GrantID != "" && !grantIDPattern.MatchString(r.GrantID):
		return nil, errors.New("receipt: malformed grant ID")
	case !IsProviderName(r.Provider):
		return nil, errors.New("receipt: provider is not an ENS name")
	case !txIDPattern.MatchString(r.TxID):
		return nil, errors.New("receipt: malformed transaction ID")
	case r.Model == "" || !utf8.ValidString(r.Model) || utf8.RuneCountInString(r.Model) > maxModelLength:
		return nil, errors.New("receipt: model name is empty, not UTF-8 or over 64 characters")
	case !hashPattern.MatchString(r.ModelHash) || !hashPattern.MatchString(r.ReqHash) || !hashPattern.MatchString(r.ResHash):
		return nil, errors.New("receipt: malformed hash")
	case !amountPattern.MatchString(r.Amount):
		return nil, errors.New("receipt: malformed amount")
	}
	for _, n := range []int64{r.Seed, r.TokensIn, r.TokensOut} {
		if n < 0 || n > maxCount {
			return nil, errors.New("receipt: count out of range")
		}
	}

	// Keys in the order RFC 8785 sorts them.
	var b bytes.Buffer
	b.WriteString(`{"amount":`)
	writeString(&b, r.Amount)
	if r.GrantID != "" {
		b.WriteString(`,"grantId":`)
		writeString(&b, r.GrantID)
	}
	b.WriteString(`,"model":`)
	writeString(&b, r.Model)
	b.WriteString(`,"modelHash":`)
	writeString(&b, r.ModelHash)
	b.WriteString(`,"provider":`)
	writeString(&b, r.Provider)
	b.WriteString(`,"reqHash":`)
	writeString(&b, r.ReqHash)
	b.WriteString(`,"resHash":`)
	writeString(&b, r.ResHash)
	fmt.Fprintf(&b, `,"seed":%d,"tokensIn":%d,"tokensOut":%d,"txId":`, r.Seed, r.TokensIn, r.TokensOut)
	writeString(&b, r.TxID)
	b.WriteString(`,"type":"usage.receipt","v":1}`)
	if b.Len() > MaxMessageBytes {
		return nil, errors.New("receipt: over 1024 bytes")
	}
	return b.Bytes(), nil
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

// Call is a paid call that was served.
type Call struct {
	Transaction string // the settled payment, "0.0.x@seconds.nanos"
	Model       string
	Amount      string // smallest units of the asset
	Request     []byte // the request body as the caller sent it
	Answer      []byte // the upstream's answer as the caller gets it
	ContentType string // of the answer
}

// Build fills a receipt from a served call.
//
// The schema was written for the canonical inference request, while the
// gateway passes an OpenAI body through. These rules are provisional until
// the two are reconciled (see the README, "Receipts"):
//   - reqHash is the SHA-256 of the request body as the caller sent it;
//   - resHash is the SHA-256 of the text of the first choice, empty if none;
//   - seed is the request's seed, 0 without one;
//   - token counts are the answer's usage, 0 where it has none;
//   - modelHash is UnknownModelHash;
//   - grantId is left out.
func Build(provider string, call Call) (Receipt, error) {
	txID, ok := MirrorTxID(call.Transaction)
	if !ok {
		return Receipt{}, errors.New("receipt: malformed transaction ID")
	}
	text, usage := readAnswer(call.Answer, call.ContentType)
	return Receipt{
		Provider:  provider,
		TxID:      txID,
		Model:     call.Model,
		ModelHash: UnknownModelHash,
		Seed:      requestSeed(call.Request),
		TokensIn:  usage.PromptTokens.count(),
		TokensOut: usage.CompletionTokens.count(),
		Amount:    call.Amount,
		ReqHash:   sha256Hex(call.Request),
		ResHash:   sha256Hex([]byte(text)),
	}, nil
}

func sha256Hex(data []byte) string {
	sum := sha256.Sum256(data)
	return hex.EncodeToString(sum[:])
}

// counter reads a JSON number that is a count, and anything else as zero.
type counter int64

func (c *counter) UnmarshalJSON(data []byte) error {
	n, err := strconv.ParseInt(string(data), 10, 64)
	if err == nil && n >= 0 && n <= maxCount {
		*c = counter(n)
	}
	return nil
}

func (c counter) count() int64 { return int64(c) }

func requestSeed(body []byte) int64 {
	var req struct {
		Seed counter `json:"seed"`
	}
	if json.Unmarshal(body, &req) != nil {
		return 0
	}
	return req.Seed.count()
}

type usage struct {
	PromptTokens     counter `json:"prompt_tokens"`
	CompletionTokens counter `json:"completion_tokens"`
}

// text reads a JSON string, and anything else (null, content parts) as empty.
type text string

func (t *text) UnmarshalJSON(data []byte) error {
	var s string
	if json.Unmarshal(data, &s) == nil {
		*t = text(s)
	}
	return nil
}

type completion struct {
	Choices []struct {
		Index   int `json:"index"`
		Message struct {
			Content text `json:"content"`
		} `json:"message"`
		Delta struct {
			Content text `json:"content"`
		} `json:"delta"`
	} `json:"choices"`
	Usage *usage `json:"usage"`
}

// readAnswer returns the text of the first choice and the token counts, from
// a chat completion or from a stream of chat completion chunks. An answer it
// cannot read gives an empty text and zero counts.
func readAnswer(answer []byte, contentType string) (string, usage) {
	mediaType, _, _ := strings.Cut(contentType, ";")
	if !strings.EqualFold(strings.TrimSpace(mediaType), "text/event-stream") {
		var c completion
		if json.Unmarshal(answer, &c) != nil {
			return "", usage{}
		}
		var out string
		for _, choice := range c.Choices {
			if choice.Index == 0 {
				out = string(choice.Message.Content)
				break
			}
		}
		if c.Usage == nil {
			return out, usage{}
		}
		return out, *c.Usage
	}

	var out strings.Builder
	var counts usage
	for line := range bytes.Lines(answer) {
		data, isData := bytes.CutPrefix(bytes.TrimRight(line, "\r\n"), []byte("data:"))
		if !isData {
			continue
		}
		var c completion
		if json.Unmarshal(bytes.TrimSpace(data), &c) != nil {
			continue // "[DONE]" or a line that is not a chunk
		}
		for _, choice := range c.Choices {
			if choice.Index == 0 {
				out.WriteString(string(choice.Delta.Content))
			}
		}
		if c.Usage != nil {
			counts = *c.Usage
		}
	}
	return out.String(), counts
}
