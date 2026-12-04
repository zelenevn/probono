package receipt

import (
	"bytes"
	"encoding/json"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"

	"github.com/zelenevn/probono/backend/indexer/internal/mirror"
)

// shared is the folder of the schema's own fixtures.
const shared = "../../../../packages/shared/fixtures"

// expected reads the canonical form of every valid fixture, by fixture name.
func expected(t *testing.T) map[string]string {
	t.Helper()
	raw, err := os.ReadFile(filepath.Join(shared, "expected-canonical.json"))
	if err != nil {
		t.Skipf("shared fixtures are not here (the indexer was copied out of the repo): %v", err)
	}
	var index map[string]struct {
		Canonical string `json:"canonical"`
	}
	if err := json.Unmarshal(raw, &index); err != nil {
		t.Fatal(err)
	}
	out := make(map[string]string, len(index))
	for name, entry := range index {
		out[name] = entry.Canonical
	}
	return out
}

func TestParseAcceptsTheSharedFixtures(t *testing.T) {
	seen := 0
	for name, canonical := range expected(t) {
		if !strings.HasPrefix(name, "usage.receipt/valid/") {
			continue
		}
		seen++
		fields, err := Parse([]byte(canonical))
		if err != nil {
			t.Errorf("%s: %v", name, err)
			continue
		}
		var want struct {
			TxID   string `json:"txId"`
			Amount string `json:"amount"`
		}
		if err := json.Unmarshal([]byte(canonical), &want); err != nil {
			t.Fatal(err)
		}
		if fields.TxID != want.TxID || fields.Amount != want.Amount {
			t.Errorf("%s: fields = %+v, want %+v", name, fields, want)
		}
	}
	if seen == 0 {
		t.Error("no usage.receipt fixtures found")
	}
}

// Other message types share the receipt log; none of them is a receipt.
func TestParseRefusesOtherMessageTypes(t *testing.T) {
	seen := 0
	for name, canonical := range expected(t) {
		if strings.HasPrefix(name, "usage.receipt/") {
			continue
		}
		seen++
		if _, err := Parse([]byte(canonical)); err == nil {
			t.Errorf("%s was read as a receipt", name)
		}
	}
	if seen == 0 {
		t.Error("no fixtures of other types found")
	}
}

// The invalid fixtures are written for people, with whitespace. Each is
// written canonically here, so it is refused for what it holds, not for its
// layout.
func TestParseRefusesTheSharedInvalidFixtures(t *testing.T) {
	paths, err := filepath.Glob(filepath.Join(shared, "usage.receipt", "invalid", "*", "*.json"))
	if err != nil {
		t.Fatal(err)
	}
	if len(paths) == 0 {
		t.Skip("shared fixtures are not here")
	}
	for _, path := range paths {
		raw, err := os.ReadFile(path)
		if err != nil {
			t.Fatal(err)
		}
		payload := canonicalize(t, raw)
		_, err = Parse(payload)
		if err == nil {
			t.Errorf("%s was accepted: %s", filepath.Base(path), payload)
			continue
		}
		if err.Error() == "not canonical JSON" {
			t.Errorf("%s was refused only for its layout", filepath.Base(path))
		}
	}
}

// canonicalize writes any JSON value with sorted keys and no whitespace. The
// fixtures' keys are ASCII, so byte order is the order RFC 8785 asks for.
func canonicalize(t *testing.T, raw []byte) []byte {
	t.Helper()
	decoder := json.NewDecoder(bytes.NewReader(raw))
	decoder.UseNumber()
	var value any
	if err := decoder.Decode(&value); err != nil {
		t.Fatal(err)
	}
	var b bytes.Buffer
	var write func(v any)
	write = func(v any) {
		switch v := v.(type) {
		case map[string]any:
			keys := make([]string, 0, len(v))
			for k := range v {
				keys = append(keys, k)
			}
			slices.Sort(keys)
			b.WriteByte('{')
			for i, k := range keys {
				if i > 0 {
					b.WriteByte(',')
				}
				writeString(&b, k)
				b.WriteByte(':')
				write(v[k])
			}
			b.WriteByte('}')
		case string:
			writeString(&b, v)
		case json.Number:
			b.WriteString(string(v))
		default:
			t.Fatalf("unexpected value %T in a fixture", v)
		}
	}
	write(value)
	return b.Bytes()
}

// valid is a receipt as the gateway posts it.
const valid = `{"amount":"15000000","model":"claude-opus-5-5",` +
	`"modelHash":"0000000000000000000000000000000000000000000000000000000000000000",` +
	`"provider":"test.providers.probono.eth",` +
	`"reqHash":"9e6d55ccb61d1c65f35025aa0e974f2a3e14de095e98e869b89a202e28872145",` +
	`"resHash":"8181818181818181818181818181818181818181818181818181818181818181",` +
	`"seed":0,"tokensIn":12,"tokensOut":34,"txId":"0.0.7162784-1796402565-237310203","type":"usage.receipt","v":1}`

func TestParseAcceptsAGatewayReceipt(t *testing.T) {
	fields, err := Parse([]byte(valid))
	if err != nil {
		t.Fatal(err)
	}
	if fields != (Fields{TxID: "0.0.7162784-1796402565-237310203", Amount: "15000000"}) {
		t.Errorf("fields = %+v", fields)
	}
}

func TestParseReadsModelNamesLikeTheGateway(t *testing.T) {
	// Escaped the RFC 8785 way: quote, backslash, control characters only.
	model := `"model":"a\"b\\c\n<&>` + " é" + `\u0001"`
	if _, err := Parse([]byte(strings.Replace(valid, `"model":"claude-opus-5-5"`, model, 1))); err != nil {
		t.Errorf("escaped model: %v", err)
	}
	// 64 four-byte characters are 64 code points.
	long := `"model":"` + strings.Repeat("😀", 64) + `"`
	if _, err := Parse([]byte(strings.Replace(valid, `"model":"claude-opus-5-5"`, long, 1))); err != nil {
		t.Errorf("64 code points: %v", err)
	}
}

// Seconds with leading zeros name the same transaction; the Mirror Node
// prints them without.
func TestParseWritesTheTransactionIDAsTheMirrorNodeDoes(t *testing.T) {
	payload := strings.Replace(valid, `"txId":"0.0.7162784-1796402565-237310203"`, `"txId":"0.0.7162784-001796402565-237310203"`, 1)
	fields, err := Parse([]byte(payload))
	if err != nil {
		t.Fatal(err)
	}
	if fields.TxID != "0.0.7162784-1796402565-237310203" {
		t.Errorf("txId = %q", fields.TxID)
	}
	payload = strings.Replace(valid, `"txId":"0.0.7162784-1796402565-237310203"`, `"txId":"0.0.7162784-000-237310203"`, 1)
	if fields, err := Parse([]byte(payload)); err != nil || fields.TxID != "0.0.7162784-0-237310203" {
		t.Errorf("zero seconds: %+v, %v", fields, err)
	}
}

func TestParseRefuses(t *testing.T) {
	replace := func(old, new string) string {
		if !strings.Contains(valid, old) {
			t.Fatalf("%q is not in the receipt", old)
		}
		return strings.Replace(valid, old, new, 1)
	}
	tests := map[string]string{
		// Not canonical.
		"whitespace":            strings.Replace(valid, `,"model"`, `, "model"`, 1),
		"a trailing newline":    valid + "\n",
		"keys out of order":     `{"model":"claude-opus-5-5",` + strings.Replace(valid[1:], `"model":"claude-opus-5-5",`, "", 1),
		"a number in a string":  replace(`"seed":0`, `"seed":"0"`),
		"a fraction":            replace(`"tokensIn":12`, `"tokensIn":12.0`),
		"an exponent":           replace(`"tokensIn":12`, `"tokensIn":1.2e1`),
		"a grant ID of null":    replace(`"amount":"15000000",`, `"amount":"15000000","grantId":null,`),
		"a key in another case": replace(`"txId"`, `"TxId"`),
		"a duplicate key":       replace(`"amount":"15000000",`, `"amount":"1","amount":"15000000",`),
		"an escaped letter":     replace(`claude`, `\`+`u0063laude`),
		"an escaped slash":      replace(`claude-opus`, `claude\/opus`),
		// Not a receipt by the schema.
		"another type":          replace(`"type":"usage.receipt"`, `"type":"usage.receipts"`),
		"version 2":             replace(`"v":1`, `"v":2`),
		"an unknown field":      replace(`"amount":"15000000",`, `"amount":"15000000","extra":"x",`),
		"no transaction ID":     replace(`,"txId":"0.0.7162784-1796402565-237310203"`, ``),
		"an SDK transaction ID": replace(`0.0.7162784-1796402565-237310203`, `0.0.7162784@1796402565.237310203`),
		"short nanos":           replace(`-237310203"`, `-23731020"`),
		"a numeric amount":      replace(`"amount":"15000000"`, `"amount":15000000`),
		"an amount with a zero": replace(`"amount":"15000000"`, `"amount":"015000000"`),
		"a negative count":      replace(`"tokensOut":34`, `"tokensOut":-34`),
		"a seed over 2^53-1":    replace(`"seed":0`, `"seed":9007199254740992`),
		"an upper-case hash":    replace(`9e6d55cc`, `9E6D55CC`),
		"an empty model":        replace(`"model":"claude-opus-5-5"`, `"model":""`),
		"65 code points":        replace(`"model":"claude-opus-5-5"`, `"model":"`+strings.Repeat("m", 65)+`"`),
		"a provider in caps":    replace(`test.providers.probono.eth`, `Test.providers.probono.eth`),
		"a provider not on ENS": replace(`test.providers.probono.eth`, `test.providers.example.org`),
		"a short grant ID":      replace(`"amount":"15000000",`, `"amount":"15000000","grantId":"ab",`),
		"an array":              `[` + valid + `]`,
		"not JSON":              `usage.receipt`,
		"not UTF-8":             replace(`claude`, "cl\xffude"),
		"over 1024 bytes":       replace(`"model":"claude-opus-5-5"`, `"model":"`+strings.Repeat("é", 64)+`"`) + strings.Repeat(" ", 600),
	}
	for name, payload := range tests {
		if fields, err := Parse([]byte(payload)); err == nil {
			t.Errorf("%s: accepted as %+v", name, fields)
		}
	}
}

func TestFrom(t *testing.T) {
	m := mirror.Message{Sequence: 5, Consensus: 1796402580373057825, Payer: "0.0.11716993", Payload: []byte(valid)}

	got, err := From("0.0.11730527", m)
	if err != nil {
		t.Fatal(err)
	}
	want := Receipt{
		Topic:     "0.0.11730527",
		Sequence:  5,
		Consensus: 1796402580373057825,
		PostedBy:  "0.0.11716993",
		TxID:      "0.0.7162784-1796402565-237310203",
		Amount:    "15000000",
		Message:   []byte(valid),
	}
	if got.Topic != want.Topic || got.Sequence != want.Sequence || got.Consensus != want.Consensus ||
		got.PostedBy != want.PostedBy || got.TxID != want.TxID || got.Amount != want.Amount ||
		!bytes.Equal(got.Message, want.Message) {
		t.Errorf("From = %+v, want %+v", got, want)
	}

	m.Payload = []byte(`{"type":"policy.decision"}`)
	if _, err := From("0.0.11730527", m); err == nil {
		t.Error("another message type was read as a receipt")
	}
}

// The size and provider limits, each reached by a receipt that is canonical
// and breaks nothing else.
func TestParseLimits(t *testing.T) {
	withTxID := func(account string) string {
		return strings.Replace(valid, `"txId":"0.0.7162784-`, `"txId":"0.0.`+account+`-`, 1)
	}
	room := maxMessageBytes - len(withTxID(""))
	account := "1" + strings.Repeat("0", room-1)
	if payload := withTxID(account); len(payload) != 1024 {
		t.Fatalf("built %d bytes", len(payload))
	} else if _, err := Parse([]byte(payload)); err != nil {
		t.Errorf("1024 bytes: %v", err)
	}
	if _, err := Parse([]byte(withTxID(account + "0"))); err == nil || err.Error() != "over 1024 bytes" {
		t.Errorf("1025 bytes: %v", err)
	}

	withProvider := func(name string) string {
		return strings.Replace(valid, `"provider":"test.providers.probono.eth"`, `"provider":"`+name+`"`, 1)
	}
	if _, err := Parse([]byte(withProvider(strings.Repeat("a", 76) + ".eth"))); err != nil {
		t.Errorf("80 characters: %v", err)
	}
	if _, err := Parse([]byte(withProvider(strings.Repeat("a", 77) + ".eth"))); err == nil {
		t.Error("81 characters were accepted")
	}
}
