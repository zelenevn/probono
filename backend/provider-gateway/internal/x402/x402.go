// Package x402 holds the x402 v2 wire types and the facilitator client.
package x402

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"strings"
)

const (
	HeaderRequired  = "PAYMENT-REQUIRED"  // server to client, 402
	HeaderSignature = "PAYMENT-SIGNATURE" // client to server, retry
	HeaderResponse  = "PAYMENT-RESPONSE"  // server to client, 200
	Version         = 2
)

// maxResponseBytes caps what is read from a facilitator answer.
const maxResponseBytes = 1 << 20

// maxExcerptBytes caps how much of a facilitator answer goes into an error.
const maxExcerptBytes = 200

type Requirements struct {
	Scheme            string         `json:"scheme"`  // "exact"
	Network           string         `json:"network"` // "hedera:testnet"
	Asset             string         `json:"asset"`
	Amount            string         `json:"amount"`
	PayTo             string         `json:"payTo"`
	MaxTimeoutSeconds int            `json:"maxTimeoutSeconds"`
	Extra             map[string]any `json:"extra"` // {"feePayer": "0.0.x"}
}

type Resource struct {
	URL         string `json:"url"`
	Description string `json:"description,omitempty"`
	MimeType    string `json:"mimeType,omitempty"`
}

type Required struct {
	X402Version int            `json:"x402Version"`
	Error       string         `json:"error,omitempty"`
	Resource    Resource       `json:"resource"`
	Accepts     []Requirements `json:"accepts"`
}

type Payload struct {
	X402Version int             `json:"x402Version"`
	Resource    *Resource       `json:"resource,omitempty"`
	Accepted    Requirements    `json:"accepted"`
	Payload     json.RawMessage `json:"payload"` // {"transaction": "<base64>"}
}

type VerifyResult struct {
	IsValid        bool   `json:"isValid"`
	InvalidReason  string `json:"invalidReason,omitempty"`
	InvalidMessage string `json:"invalidMessage,omitempty"`
	Payer          string `json:"payer,omitempty"`
}

type SettleResult struct {
	Success      bool   `json:"success"`
	ErrorReason  string `json:"errorReason,omitempty"`
	ErrorMessage string `json:"errorMessage,omitempty"`
	Payer        string `json:"payer,omitempty"`
	Transaction  string `json:"transaction"` // "0.0.x@seconds.nanos"
	Network      string `json:"network"`
}

// EncodeHeader returns the Base64 of v's JSON, the form of all three headers.
func EncodeHeader(v any) (string, error) {
	raw, err := json.Marshal(v)
	if err != nil {
		return "", fmt.Errorf("encode header: %w", err)
	}
	return base64.StdEncoding.EncodeToString(raw), nil
}

// DecodePayload reads a PAYMENT-SIGNATURE header. It rejects versions other
// than 2 and a payload without a decodable, non-empty transaction, so a
// decoded Payload always fingerprints over real bytes.
//
// The header is attacker-controlled and is a secret in transit, so the errors
// are fixed strings: nothing from the header is echoed into them.
//
// The inner payload object is rewritten with unique keys and the transaction
// that was validated. Without that, a duplicate or differently cased
// "transaction" key could make the facilitator read another transaction than
// the one Fingerprint hashes, which would defeat the replay guard.
func DecodePayload(header string) (Payload, error) {
	raw, err := base64.StdEncoding.DecodeString(header)
	if err != nil {
		// Unpadded standard Base64 is accepted too.
		raw, err = base64.RawStdEncoding.DecodeString(header)
	}
	if err != nil {
		return Payload{}, errors.New("payment header is not Base64")
	}
	var p Payload
	if err := json.Unmarshal(raw, &p); err != nil {
		return Payload{}, errors.New("payment header is not a JSON payment payload")
	}
	if p.X402Version != Version {
		return Payload{}, fmt.Errorf("unsupported x402Version %d, want %d", p.X402Version, Version)
	}
	fields, text, err := transactionField(p.Payload)
	if err != nil {
		return Payload{}, err
	}
	if _, err := decodeTransaction(text); err != nil {
		return Payload{}, err
	}
	if fields["transaction"], err = json.Marshal(text); err != nil {
		return Payload{}, errors.New("payment payload cannot be re-encoded")
	}
	if p.Payload, err = json.Marshal(fields); err != nil {
		return Payload{}, errors.New("payment payload cannot be re-encoded")
	}
	return p, nil
}

// transactionField returns the fields of the inner payload object and its
// "transaction" string. The key is matched exactly, as a JavaScript
// facilitator does, not case-insensitively as encoding/json does for structs.
func transactionField(raw json.RawMessage) (map[string]json.RawMessage, string, error) {
	var fields map[string]json.RawMessage
	if err := json.Unmarshal(raw, &fields); err != nil || fields == nil {
		return nil, "", errors.New("payment payload is not a JSON object")
	}
	var text string
	if err := json.Unmarshal(fields["transaction"], &text); err != nil || text == "" {
		return nil, "", errors.New("payment payload has no transaction string")
	}
	return fields, text, nil
}

// decodeTransaction decodes the transaction Base64. Only the canonical
// standard-alphabet form is accepted, padded or unpadded: no line breaks, no
// stray trailing bits, no URL alphabet. Every Base64 decoder reads a canonical
// text as the same bytes, so the bytes hashed here are the bytes the
// facilitator submits, and the same bytes cannot be sent again under a text
// that a laxer decoder would read differently.
func decodeTransaction(text string) ([]byte, error) {
	for _, enc := range []*base64.Encoding{base64.StdEncoding, base64.RawStdEncoding} {
		b, err := enc.Strict().DecodeString(text)
		// Strict still skips CR and LF, hence the comparison.
		if err != nil || enc.EncodeToString(b) != text {
			continue
		}
		if len(b) == 0 {
			break
		}
		return b, nil
	}
	return nil, errors.New("payment transaction is not canonical standard Base64 of at least one byte")
}

// Matches reports whether accepted, the client's copy, equals r in every
// field, Extra included.
//
// Extra is compared as JSON values, so a map decoded from JSON (float64,
// nested map[string]any) equals the same map built in Go (int, typed maps).
// A nil Extra and an empty one are equal: both mean "no extra". The gateway's
// own requirements always carry feePayer, so this only decides how two
// requirements without extra compare.
func (r Requirements) Matches(accepted Requirements) bool {
	return r.Scheme == accepted.Scheme &&
		r.Network == accepted.Network &&
		r.Asset == accepted.Asset &&
		r.Amount == accepted.Amount &&
		r.PayTo == accepted.PayTo &&
		r.MaxTimeoutSeconds == accepted.MaxTimeoutSeconds &&
		extraEqual(r.Extra, accepted.Extra)
}

func extraEqual(a, b map[string]any) bool {
	if len(a) == 0 || len(b) == 0 {
		return len(a) == len(b)
	}
	ca, errA := canonicalJSON(a)
	cb, errB := canonicalJSON(b)
	return errA == nil && errB == nil && bytes.Equal(ca, cb)
}

// canonicalJSON round-trips v through JSON so that every number is a float64
// and every object a map, which encoding/json writes with sorted keys.
func canonicalJSON(v any) ([]byte, error) {
	raw, err := json.Marshal(v)
	if err != nil {
		return nil, err
	}
	var plain any
	if err := json.Unmarshal(raw, &plain); err != nil {
		return nil, err
	}
	return json.Marshal(plain)
}

// Fingerprint is the SHA-256 hex of the decoded transaction bytes, for the
// replay guard. The padded and the unpadded Base64 of the same bytes share a
// fingerprint.
//
// A Payload from DecodePayload always has a transaction. For one built by
// hand without a decodable transaction the result is "invalid:" followed by
// the SHA-256 hex of the raw payload: it is not 64 hex characters, so it can
// never equal the fingerprint of a real transaction.
func (p Payload) Fingerprint() string {
	if _, text, err := transactionField(p.Payload); err == nil {
		if b, err := decodeTransaction(text); err == nil {
			sum := sha256.Sum256(b)
			return hex.EncodeToString(sum[:])
		}
	}
	sum := sha256.Sum256(p.Payload)
	return "invalid:" + hex.EncodeToString(sum[:])
}

// Facilitator calls an x402 facilitator.
type Facilitator struct {
	baseURL string
	hc      *http.Client
}

// NewFacilitator takes the base URL with or without a trailing slash. A nil
// hc means http.DefaultClient; the caller bounds each call with its context.
func NewFacilitator(baseURL string, hc *http.Client) *Facilitator {
	if hc == nil {
		hc = http.DefaultClient
	}
	return &Facilitator{baseURL: strings.TrimRight(baseURL, "/"), hc: hc}
}

// FeePayer reads the fee payer for network from GET /supported.
func (f *Facilitator) FeePayer(ctx context.Context, network string) (string, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, f.baseURL+"/supported", nil)
	if err != nil {
		return "", fmt.Errorf("facilitator /supported: %w", err)
	}
	status, body, err := f.do(req)
	if err != nil {
		return "", fmt.Errorf("facilitator /supported: %w", err)
	}
	if status < 200 || status > 299 {
		return "", fmt.Errorf("facilitator /supported: HTTP %d: %s", status, excerpt(body, ""))
	}
	var supported struct {
		Kinds []struct {
			X402Version int            `json:"x402Version"`
			Scheme      string         `json:"scheme"`
			Network     string         `json:"network"`
			Extra       map[string]any `json:"extra"`
		} `json:"kinds"`
	}
	if err := json.Unmarshal(body, &supported); err != nil {
		return "", fmt.Errorf("facilitator /supported: answer is not the expected JSON: %s", excerpt(body, ""))
	}
	for _, kind := range supported.Kinds {
		if kind.X402Version != Version || kind.Scheme != "exact" || kind.Network != network {
			continue
		}
		feePayer, _ := kind.Extra["feePayer"].(string)
		if feePayer == "" {
			return "", fmt.Errorf("facilitator /supported: no feePayer for exact on %s", network)
		}
		return feePayer, nil
	}
	return "", fmt.Errorf("facilitator /supported: x402 v%d exact on %s is not listed", Version, network)
}

// Verify asks the facilitator whether p pays r. r must be the gateway's own
// requirements; the client's copy travels only inside p.
//
// A rejection (isValid false) is a result with a nil error. An unreachable
// facilitator, a 5xx, or an answer without a boolean isValid is an error. A
// 4xx counts as a rejection only when its body is a well-formed one: isValid
// false with an invalidReason. Any other 4xx is an error, because it says the
// request was wrong, not the payment.
func (f *Facilitator) Verify(ctx context.Context, p Payload, r Requirements) (VerifyResult, error) {
	status, body, err := f.post(ctx, "/verify", p, r)
	if err != nil {
		return VerifyResult{}, err
	}
	var answer struct {
		VerifyResult
		IsValid *bool `json:"isValid"`
	}
	decoded := json.Unmarshal(body, &answer) == nil && answer.IsValid != nil
	if decoded {
		answer.VerifyResult.IsValid = *answer.IsValid
	}
	switch {
	case status >= 200 && status <= 299 && decoded:
		return answer.VerifyResult, nil
	case status >= 400 && status <= 499 && decoded && !*answer.IsValid && answer.InvalidReason != "":
		return answer.VerifyResult, nil
	}
	return VerifyResult{}, answerError("/verify", status, body, p)
}

// Settle asks the facilitator to submit the payment. r must be the gateway's
// own requirements.
//
// A refusal (success false) is a result with a nil error, on a 2xx and also
// on a 4xx whose body is a well-formed refusal: success false with an
// errorReason. Some facilitators answer a refused settle that way. A 5xx is
// always an error, since the payment may or may not have been submitted, and
// so is success true without a transaction ID: a caller can trust that
// Success comes with a Transaction.
func (f *Facilitator) Settle(ctx context.Context, p Payload, r Requirements) (SettleResult, error) {
	status, body, err := f.post(ctx, "/settle", p, r)
	if err != nil {
		return SettleResult{}, err
	}
	var answer struct {
		SettleResult
		Success *bool `json:"success"`
	}
	decoded := json.Unmarshal(body, &answer) == nil && answer.Success != nil
	if decoded {
		answer.SettleResult.Success = *answer.Success
	}
	switch {
	case status >= 200 && status <= 299 && decoded:
		if *answer.Success && answer.Transaction == "" {
			return SettleResult{}, errors.New("facilitator /settle: success without a transaction ID")
		}
		return answer.SettleResult, nil
	case status >= 400 && status <= 499 && decoded && !*answer.Success && answer.ErrorReason != "":
		return answer.SettleResult, nil
	}
	return SettleResult{}, answerError("/settle", status, body, p)
}

// post sends the body both /verify and /settle take.
func (f *Facilitator) post(ctx context.Context, path string, p Payload, r Requirements) (int, []byte, error) {
	sent, err := json.Marshal(struct {
		X402Version         int          `json:"x402Version"`
		PaymentPayload      Payload      `json:"paymentPayload"`
		PaymentRequirements Requirements `json:"paymentRequirements"`
	}{Version, p, r})
	if err != nil {
		// The marshal error is not wrapped: it can quote the payload.
		return 0, nil, fmt.Errorf("facilitator %s: request cannot be encoded as JSON", path)
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, f.baseURL+path, bytes.NewReader(sent))
	if err != nil {
		return 0, nil, fmt.Errorf("facilitator %s: %w", path, err)
	}
	req.Header.Set("Content-Type", "application/json")
	status, body, err := f.do(req)
	if err != nil {
		return 0, nil, fmt.Errorf("facilitator %s: %w", path, err)
	}
	return status, body, nil
}

// do returns the status and the body, which may not exceed maxResponseBytes.
func (f *Facilitator) do(req *http.Request) (int, []byte, error) {
	resp, err := f.hc.Do(req)
	if err != nil {
		return 0, nil, err
	}
	defer resp.Body.Close()
	body, err := io.ReadAll(io.LimitReader(resp.Body, maxResponseBytes+1))
	if err != nil {
		return 0, nil, fmt.Errorf("read answer: %w", err)
	}
	if len(body) > maxResponseBytes {
		return 0, nil, fmt.Errorf("answer is larger than %d bytes", maxResponseBytes)
	}
	return resp.StatusCode, body, nil
}

func answerError(path string, status int, body []byte, p Payload) error {
	_, transaction, _ := transactionField(p.Payload)
	if status < 200 || status > 299 {
		return fmt.Errorf("facilitator %s: HTTP %d: %s", path, status, excerpt(body, transaction))
	}
	return fmt.Errorf("facilitator %s: HTTP %d with an unexpected body: %s", path, status, excerpt(body, transaction))
}

// excerpt quotes the start of a facilitator answer for an error. Errors are
// logged, so an answer that echoes the payment is withheld entirely.
func excerpt(body []byte, transaction string) string {
	// Even a short run of the transaction marks the answer as an echo.
	// Backslashes are dropped first because JSON may write "/" as "\/".
	plain := bytes.ReplaceAll(body, []byte(`\`), nil)
	if probe := transaction[:min(len(transaction), 16)]; probe != "" && bytes.Contains(plain, []byte(probe)) {
		return "(answer withheld: it echoes the payment)"
	}
	if len(body) > maxExcerptBytes {
		return fmt.Sprintf("%q...", body[:maxExcerptBytes])
	}
	return fmt.Sprintf("%q", body)
}
