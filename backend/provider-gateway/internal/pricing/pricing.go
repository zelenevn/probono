// Package pricing reads the price table and prices a request by its output
// limit.
package pricing

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"strconv"
	"strings"
	"unicode/utf8"
)

var (
	ErrUnknownModel = errors.New("model is not sold")
	ErrTooLarge     = errors.New("output limit is above the top tier")
	ErrMultiple     = errors.New("n above 1 is not supported")
)

// wildcard is the model name whose tiers price any model without its own entry.
const wildcard = "*"

// Request is what the gateway reads from a chat completions body.
type Request struct {
	Model    string
	Limit    int64 // output limit; 0 when the request sets none
	HasLimit bool
	Stream   bool
	N        int64 // 1 when absent
	// HasMaxTokens says the limit was given as max_tokens, the key every
	// upstream reads. Without it Quote adds max_tokens to the body.
	HasMaxTokens bool
}

type Quote struct {
	Amount string // smallest units of the asset
	Limit  int64  // the tier's output limit
	Body   []byte // the body to forward; differs from the input only if max_tokens was added
}

type tier struct {
	MaxOutputTokens int64  `json:"max_output_tokens"`
	Amount          string `json:"amount"`
}

// Table is read-only once loaded, so any number of goroutines may use it. The
// zero value sells nothing.
type Table struct {
	models map[string][]tier
}

// Load reads the price file. Amounts need not grow with the tier: that is the
// provider's choice.
// TODO: prices will come from the manifest or a provider tool.
func Load(path string) (Table, error) {
	data, err := os.ReadFile(path)
	if err != nil {
		return Table{}, err
	}
	t, err := parse(data)
	if err != nil {
		return Table{}, fmt.Errorf("%s: %w", path, err)
	}
	return t, nil
}

func parse(data []byte) (Table, error) {
	var file struct {
		Models json.RawMessage `json:"models"`
	}
	dec := json.NewDecoder(bytes.NewReader(data))
	dec.DisallowUnknownFields()
	if err := dec.Decode(&file); err != nil {
		return Table{}, err
	}
	if _, err := dec.Token(); err != io.EOF {
		return Table{}, errors.New("data after the top-level object")
	}
	if len(file.Models) == 0 || string(file.Models) == "null" {
		return Table{}, errors.New("models is missing")
	}

	// Walk models by hand: decoding into a map would silently keep the last of
	// two entries for the same model.
	dec = json.NewDecoder(bytes.NewReader(file.Models))
	if tok, err := dec.Token(); err != nil || tok != json.Delim('{') {
		return Table{}, errors.New("models must be an object")
	}
	dec.DisallowUnknownFields()
	models := make(map[string][]tier)
	for dec.More() {
		tok, err := dec.Token()
		if err != nil {
			return Table{}, err
		}
		name := tok.(string)
		if name == "" {
			return Table{}, errors.New("empty model name")
		}
		if _, dup := models[name]; dup {
			return Table{}, fmt.Errorf("model %q listed twice", name)
		}
		var tiers []tier
		if err := dec.Decode(&tiers); err != nil {
			return Table{}, fmt.Errorf("model %q: %w", name, err)
		}
		if err := checkTiers(tiers); err != nil {
			return Table{}, fmt.Errorf("model %q: %w", name, err)
		}
		models[name] = tiers
	}
	if len(models) == 0 {
		return Table{}, errors.New("no models listed")
	}
	return Table{models: models}, nil
}

func checkTiers(tiers []tier) error {
	if len(tiers) == 0 {
		return errors.New("no tiers")
	}
	for i, tr := range tiers {
		if tr.MaxOutputTokens < 1 {
			return fmt.Errorf("tier %d: max_output_tokens must be at least 1", i)
		}
		if i > 0 && tr.MaxOutputTokens <= tiers[i-1].MaxOutputTokens {
			return fmt.Errorf("tier %d: max_output_tokens must be above the tier before it", i)
		}
		if !canonicalAmount(tr.Amount) {
			return fmt.Errorf("tier %d: amount must be a positive integer in decimal digits, got %q", i, tr.Amount)
		}
	}
	return nil
}

// canonicalAmount accepts digits with no sign and no leading zero, up to
// MaxInt64: Hedera amounts are int64, and a larger price could be settled but
// never confirmed.
func canonicalAmount(s string) bool {
	if s == "" || s[0] == '0' {
		return false
	}
	for i := 0; i < len(s); i++ {
		if s[i] < '0' || s[i] > '9' {
			return false
		}
	}
	_, err := strconv.ParseInt(s, 10, 64)
	return err == nil
}

// Sells reports whether the table has a price for model.
func (t Table) Sells(model string) bool {
	return t.tiers(model) != nil
}

func (t Table) tiers(model string) []tier {
	if tiers, ok := t.models[model]; ok {
		return tiers
	}
	return t.models[wildcard]
}

// Quote prices req. body is the request body req was read from. When the
// body sets max_tokens, Quote.Body is body itself; otherwise it is a new slice
// with max_tokens added: the top tier's limit for a request without a limit,
// and the request's own limit when it came as max_completion_tokens only. An
// upstream that does not know max_completion_tokens would otherwise generate
// without a limit for the price of the smallest tier.
func (t Table) Quote(req Request, body []byte) (Quote, error) {
	if req.N > 1 {
		return Quote{}, ErrMultiple
	}
	tiers := t.tiers(req.Model)
	if tiers == nil {
		return Quote{}, ErrUnknownModel
	}
	top := tiers[len(tiers)-1]
	if !req.HasLimit {
		out, err := addLimit(body, top.MaxOutputTokens)
		if err != nil {
			return Quote{}, err
		}
		return Quote{Amount: top.Amount, Limit: top.MaxOutputTokens, Body: out}, nil
	}
	if req.Limit < 1 {
		return Quote{}, errors.New("output limit must be at least 1")
	}
	for _, tr := range tiers {
		if req.Limit <= tr.MaxOutputTokens {
			out := body
			if !req.HasMaxTokens {
				var err error
				if out, err = addLimit(body, req.Limit); err != nil {
					return Quote{}, err
				}
			}
			return Quote{Amount: tr.Amount, Limit: tr.MaxOutputTokens, Body: out}, nil
		}
	}
	return Quote{}, fmt.Errorf("%w (%d)", ErrTooLarge, top.MaxOutputTokens)
}

// addLimit splices max_tokens in right after the opening brace instead of
// re-encoding, so every other byte of the body reaches the upstream as sent.
func addLimit(body []byte, limit int64) ([]byte, error) {
	open := bytes.IndexByte(body, '{')
	if open < 0 || len(bytes.TrimLeft(body[:open], " \t\r\n")) != 0 {
		return nil, errors.New("body must be a JSON object")
	}
	field := `"max_tokens":` + strconv.FormatInt(limit, 10)
	rest := bytes.TrimLeft(body[open+1:], " \t\r\n")
	if len(rest) == 0 {
		return nil, errors.New("body must be a JSON object")
	}
	if rest[0] != '}' {
		field += ","
	}
	out := make([]byte, 0, len(body)+len(field))
	out = append(out, body[:open+1]...)
	out = append(out, field...)
	out = append(out, body[open+1:]...)
	return out, nil
}

// Keys the gateway reads, and keys some upstreams honour that would let a
// caller pay for one size and get another: n_predict (llama.cpp) and
// max_new_tokens (TGI) set the output limit, best_of (vLLM) multiplies the
// work like n.
const (
	keyModel     = "model"
	keyMaxTokens = "max_tokens"
	keyMaxCompl  = "max_completion_tokens"
	keyStream    = "stream"
	keyN         = "n"
)

var (
	readKeys    = []string{keyModel, keyMaxTokens, keyMaxCompl, keyStream, keyN}
	refusedKeys = []string{"n_predict", "max_new_tokens", "best_of"}
)

var errNotObject = errors.New("body must be one JSON object")

// Inspect reads model, the output limit, stream and n from a request body.
//
// It walks the top-level object token by token rather than decoding into a
// struct, because parsers disagree on duplicate keys (first or last wins) and
// on case (Go's encoding/json matches "MAX_TOKENS" to max_tokens). Any body
// on which two upstreams could read a different limit, model or n is refused.
// Error messages are fixed and never quote the body.
func Inspect(body []byte) (Request, error) {
	if !utf8.Valid(body) {
		return Request{}, errors.New("body must be UTF-8")
	}
	dec := json.NewDecoder(bytes.NewReader(body))
	dec.UseNumber()
	if tok, err := dec.Token(); err != nil || tok != json.Delim('{') {
		return Request{}, errNotObject
	}

	req := Request{N: 1}
	var maxTokens, maxCompl int64
	seen := make(map[string]bool)
	for dec.More() {
		tok, err := dec.Token()
		if err != nil {
			return Request{}, errNotObject
		}
		key := tok.(string)
		if err := checkKey(key); err != nil {
			return Request{}, err
		}
		if !isReadKey(key) {
			var skip json.RawMessage
			if err := dec.Decode(&skip); err != nil {
				return Request{}, errNotObject
			}
			continue
		}
		if seen[key] {
			return Request{}, fmt.Errorf("%s appears more than once", key)
		}
		seen[key] = true
		val, err := dec.Token()
		if err != nil {
			return Request{}, errNotObject
		}
		switch key {
		case keyModel:
			s, ok := val.(string)
			if !ok || s == "" {
				return Request{}, errors.New("model must be a non-empty string")
			}
			req.Model = s
		case keyMaxTokens, keyMaxCompl:
			// null is refused rather than treated as absent: the gateway would
			// then add max_tokens and the forwarded body would hold it twice.
			n, ok := positiveInt(val)
			if !ok {
				return Request{}, fmt.Errorf("%s must be an integer of at least 1", key)
			}
			if key == keyMaxTokens {
				maxTokens = n
				req.HasMaxTokens = true
			} else {
				maxCompl = n
			}
			req.HasLimit = true
		case keyStream:
			if val == nil {
				break
			}
			b, ok := val.(bool)
			if !ok {
				return Request{}, errors.New("stream must be a boolean")
			}
			req.Stream = b
		case keyN:
			if val == nil {
				break
			}
			n, ok := positiveInt(val)
			if !ok {
				return Request{}, errors.New("n must be an integer of at least 1")
			}
			req.N = n
		}
	}
	if tok, err := dec.Token(); err != nil || tok != json.Delim('}') {
		return Request{}, errNotObject
	}
	if _, err := dec.Token(); err != io.EOF {
		return Request{}, errNotObject
	}
	if req.Model == "" {
		return Request{}, errors.New("model must be a non-empty string")
	}
	// An upstream that honours only one of the two keys must not be able to
	// produce more than was paid for.
	req.Limit = max(maxTokens, maxCompl)
	return req, nil
}

func isReadKey(key string) bool {
	for _, k := range readKeys {
		if key == k {
			return true
		}
	}
	return false
}

// checkKey refuses keys that some upstream may read as a priced key although
// they are not spelled exactly like one: case variants (Go's encoding/json
// folds case, including the Kelvin sign and long s), keys with a NUL (C
// strings end there), and the refused keys.
func checkKey(key string) error {
	if strings.ContainsRune(key, 0) {
		return errors.New("a key contains a NUL character")
	}
	for _, k := range readKeys {
		if key != k && strings.EqualFold(key, k) {
			return fmt.Errorf("a key differs from %s only in case", k)
		}
	}
	for _, k := range refusedKeys {
		if strings.EqualFold(key, k) {
			return fmt.Errorf("%s is not supported", k)
		}
	}
	return nil
}

// positiveInt accepts a JSON integer literal from 1 to MaxInt64. Exponent and
// fraction forms such as 1e3 and 1.0 are refused because upstreams differ on
// whether they are integers.
func positiveInt(val json.Token) (int64, bool) {
	num, ok := val.(json.Number)
	if !ok {
		return 0, false
	}
	s := string(num)
	for i := 0; i < len(s); i++ {
		if s[i] < '0' || s[i] > '9' {
			return 0, false
		}
	}
	n, err := strconv.ParseInt(s, 10, 64)
	if err != nil || n < 1 {
		return 0, false
	}
	return n, true
}
