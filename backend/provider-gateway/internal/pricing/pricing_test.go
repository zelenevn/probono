package pricing

import (
	"bytes"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
)

const testPrices = `{
  "models": {
    "llama3.2:3b": [
      {"max_output_tokens": 512, "amount": "1000000"},
      {"max_output_tokens": 4096, "amount": "5000000"}
    ],
    "*": [
      {"max_output_tokens": 100, "amount": "7"}
    ]
  }
}`

func writeFile(t *testing.T, content string) string {
	t.Helper()
	path := filepath.Join(t.TempDir(), "prices.json")
	if err := os.WriteFile(path, []byte(content), 0o600); err != nil {
		t.Fatal(err)
	}
	return path
}

func load(t *testing.T, content string) Table {
	t.Helper()
	tbl, err := Load(writeFile(t, content))
	if err != nil {
		t.Fatal(err)
	}
	return tbl
}

func TestLoadExample(t *testing.T) {
	tbl, err := Load("../../prices.example.json")
	if err != nil {
		t.Fatal(err)
	}
	if !tbl.Sells("llama3.2:3b") || tbl.Sells("other") {
		t.Errorf("Sells: llama3.2:3b %v, other %v", tbl.Sells("llama3.2:3b"), tbl.Sells("other"))
	}
}

func TestLoad(t *testing.T) {
	tbl := load(t, testPrices)
	want := map[string][]tier{
		"llama3.2:3b": {{512, "1000000"}, {4096, "5000000"}},
		"*":           {{100, "7"}},
	}
	if len(tbl.models) != len(want) {
		t.Fatalf("models = %v", tbl.models)
	}
	for name, tiers := range want {
		got := tbl.models[name]
		if len(got) != len(tiers) {
			t.Fatalf("%s = %v, want %v", name, got, tiers)
		}
		for i := range tiers {
			if got[i] != tiers[i] {
				t.Errorf("%s[%d] = %v, want %v", name, i, got[i], tiers[i])
			}
		}
	}
}

func TestLoadAmounts(t *testing.T) {
	tests := []struct {
		amount string
		ok     bool
	}{
		{"1", true},
		{"1000000", true},
		{"9223372036854775807", true},
		// Above int64: Hedera could never move it.
		{"9223372036854775808", false},
		{"123456789012345678901234567890", false},
		{"0", false},
		{"", false},
		{"01", false},
		{"-1", false},
		{"+1", false},
		{"1.0", false},
		{"1e6", false},
		{" 1", false},
		{"1_000", false},
	}
	for _, tt := range tests {
		t.Run(tt.amount, func(t *testing.T) {
			_, err := Load(writeFile(t, `{"models":{"m":[{"max_output_tokens":1,"amount":"`+tt.amount+`"}]}}`))
			if (err == nil) != tt.ok {
				t.Errorf("err = %v, want ok %v", err, tt.ok)
			}
		})
	}
}

func TestLoadErrors(t *testing.T) {
	tests := []struct {
		name    string
		content string
		want    string
	}{
		{"not json", `prices`, "invalid character"},
		{"empty file", ``, "EOF"},
		{"array", `[]`, "cannot unmarshal"},
		{"unknown top-level key", `{"models":{"m":[{"max_output_tokens":1,"amount":"1"}]},"modles":{}}`, "unknown field"},
		{"no models", `{}`, "models is missing"},
		{"null models", `{"models":null}`, "models is missing"},
		{"models not an object", `{"models":[]}`, "models must be an object"},
		{"empty models", `{"models":{}}`, "no models listed"},
		{"empty model name", `{"models":{"":[{"max_output_tokens":1,"amount":"1"}]}}`, "empty model name"},
		{"no tiers", `{"models":{"m":[]}}`, "no tiers"},
		{"null tiers", `{"models":{"m":null}}`, "no tiers"},
		{"model twice", `{"models":{"m":[{"max_output_tokens":1,"amount":"1"}],"m":[{"max_output_tokens":2,"amount":"1"}]}}`, "listed twice"},
		{"unknown tier field", `{"models":{"m":[{"max_output_tokens":1,"amount":"1","price":"2"}]}}`, "unknown field"},
		{"zero limit", `{"models":{"m":[{"max_output_tokens":0,"amount":"1"}]}}`, "at least 1"},
		{"missing limit", `{"models":{"m":[{"amount":"1"}]}}`, "at least 1"},
		{"negative limit", `{"models":{"m":[{"max_output_tokens":-5,"amount":"1"}]}}`, "at least 1"},
		{"fractional limit", `{"models":{"m":[{"max_output_tokens":1.5,"amount":"1"}]}}`, "cannot unmarshal"},
		{"descending", `{"models":{"m":[{"max_output_tokens":2,"amount":"1"},{"max_output_tokens":1,"amount":"1"}]}}`, "above the tier before"},
		{"equal limits", `{"models":{"m":[{"max_output_tokens":2,"amount":"1"},{"max_output_tokens":2,"amount":"3"}]}}`, "above the tier before"},
		{"numeric amount", `{"models":{"m":[{"max_output_tokens":1,"amount":1}]}}`, "cannot unmarshal"},
		{"missing amount", `{"models":{"m":[{"max_output_tokens":1}]}}`, "amount must be"},
		{"trailing data", `{"models":{"m":[{"max_output_tokens":1,"amount":"1"}]}} {}`, "data after"},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			_, err := Load(writeFile(t, tt.content))
			if err == nil || !strings.Contains(err.Error(), tt.want) {
				t.Errorf("err = %v, want it to contain %q", err, tt.want)
			}
		})
	}
}

func TestLoadMissingFile(t *testing.T) {
	if _, err := Load(filepath.Join(t.TempDir(), "none.json")); !errors.Is(err, os.ErrNotExist) {
		t.Errorf("err = %v, want ErrNotExist", err)
	}
}

func TestLoadDecreasingAmounts(t *testing.T) {
	// A cheaper large tier is the provider's business.
	load(t, `{"models":{"m":[{"max_output_tokens":1,"amount":"9"},{"max_output_tokens":2,"amount":"1"}]}}`)
}

func TestSells(t *testing.T) {
	var zero Table
	if zero.Sells("llama3.2:3b") || zero.Sells("*") || zero.Sells("") {
		t.Error("the zero Table sells something")
	}
	if _, err := zero.Quote(Request{Model: "m", N: 1}, []byte(`{"model":"m"}`)); !errors.Is(err, ErrUnknownModel) {
		t.Errorf("zero Table Quote err = %v", err)
	}

	only := load(t, `{"models":{"m":[{"max_output_tokens":1,"amount":"1"}]}}`)
	if !only.Sells("m") || only.Sells("M") || only.Sells("x") {
		t.Error("table without * sells the wrong models")
	}
	all := load(t, testPrices)
	if !all.Sells("llama3.2:3b") || !all.Sells("anything") {
		t.Error("table with * does not sell everything")
	}
}

func TestInspect(t *testing.T) {
	tests := []struct {
		name string
		body string
		want Request
	}{
		{"model only", `{"model":"m"}`, Request{Model: "m", N: 1}},
		{"max_tokens", `{"model":"m","max_tokens":100}`, Request{Model: "m", Limit: 100, HasLimit: true, N: 1, HasMaxTokens: true}},
		{"max_completion_tokens", `{"model":"m","max_completion_tokens":100}`, Request{Model: "m", Limit: 100, HasLimit: true, N: 1}},
		{"both, completion larger", `{"model":"m","max_tokens":10,"max_completion_tokens":900}`, Request{Model: "m", Limit: 900, HasLimit: true, N: 1, HasMaxTokens: true}},
		{"both, max_tokens larger", `{"max_completion_tokens":10,"max_tokens":900,"model":"m"}`, Request{Model: "m", Limit: 900, HasLimit: true, N: 1, HasMaxTokens: true}},
		{"max int64", `{"model":"m","max_tokens":9223372036854775807}`, Request{Model: "m", Limit: 9223372036854775807, HasLimit: true, N: 1, HasMaxTokens: true}},
		{"stream true", `{"model":"m","stream":true}`, Request{Model: "m", Stream: true, N: 1}},
		{"stream false", `{"model":"m","stream":false}`, Request{Model: "m", N: 1}},
		{"stream null", `{"model":"m","stream":null}`, Request{Model: "m", N: 1}},
		{"n 1", `{"model":"m","n":1}`, Request{Model: "m", N: 1}},
		{"n 3", `{"model":"m","n":3}`, Request{Model: "m", N: 3}},
		{"n null", `{"model":"m","n":null}`, Request{Model: "m", N: 1}},
		{"whitespace", " \n\t{ \"model\" : \"m\" , \"max_tokens\" : 5 }\r\n ", Request{Model: "m", Limit: 5, HasLimit: true, N: 1, HasMaxTokens: true}},
		{"escaped value", `{"model":"llama3.2"}`, Request{Model: "llama3.2", N: 1}},
		{"escaped key", `{"model":"m","max_tokens":7}`, Request{Model: "m", Limit: 7, HasLimit: true, N: 1, HasMaxTokens: true}},
		{"nested max_tokens ignored", `{"model":"m","messages":[{"role":"user","content":"x","max_tokens":99999}],"options":{"max_tokens":99999,"n":5}}`, Request{Model: "m", N: 1}},
		{"unknown fields of any type", `{"model":"m","a":1.0,"b":12345678901234567890123,"c":[[[{}]]],"d":null,"e":"max_tokens","tools":[],"a":2}`, Request{Model: "m", N: 1}},
		{"other limit-like key", `{"model":"m","max_tokens_x":1,"xmax_tokens":2}`, Request{Model: "m", N: 1}},
		{"utf-8 model", `{"model":"modèle"}`, Request{Model: "modèle", N: 1}},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			got, err := Inspect([]byte(tt.body))
			if err != nil {
				t.Fatal(err)
			}
			if got != tt.want {
				t.Errorf("got %+v, want %+v", got, tt.want)
			}
		})
	}
}

func TestInspectErrors(t *testing.T) {
	deep := `{"model":"m","x":` + strings.Repeat("[", 20000) + strings.Repeat("]", 20000) + `}`
	tests := []struct {
		name string
		body string
	}{
		{"empty", ``},
		{"whitespace", `   `},
		{"null", `null`},
		{"array", `[{"model":"m"}]`},
		{"string", `"model"`},
		{"not json", `model=m`},
		{"unterminated", `{"model":"m"`},
		{"trailing comma", `{"model":"m",}`},
		{"missing colon", `{"model" "m"}`},
		{"trailing garbage", `{"model":"m"}x`},
		{"second object", `{"model":"m"}{"model":"m","max_tokens":1}`},
		{"trailing brace", `{"model":"m"}}`},
		{"trailing nul", "{\"model\":\"m\"}\x00"},
		{"bom", "\xef\xbb\xbf{\"model\":\"m\"}"},
		{"invalid utf-8", "{\"model\":\"m\xff\"}"},
		{"invalid utf-8 in unknown field", "{\"model\":\"m\",\"x\":\"\xc0\xaf\"}"},
		{"bad nested json", `{"model":"m","x":[1,}`},
		{"too deep", deep},

		{"no model", `{"max_tokens":5}`},
		{"empty model", `{"model":""}`},
		{"null model", `{"model":null}`},
		{"numeric model", `{"model":5}`},
		{"object model", `{"model":{"name":"m"}}`},
		{"array model", `{"model":["m"]}`},

		{"max_tokens zero", `{"model":"m","max_tokens":0}`},
		{"max_tokens negative", `{"model":"m","max_tokens":-1}`},
		{"max_tokens negative zero", `{"model":"m","max_tokens":-0}`},
		{"max_tokens fraction", `{"model":"m","max_tokens":1.5}`},
		{"max_tokens 1.0", `{"model":"m","max_tokens":1.0}`},
		{"max_tokens exponent", `{"model":"m","max_tokens":1e3}`},
		{"max_tokens upper exponent", `{"model":"m","max_tokens":1E3}`},
		{"max_tokens string", `{"model":"m","max_tokens":"100"}`},
		{"max_tokens bool", `{"model":"m","max_tokens":true}`},
		{"max_tokens array", `{"model":"m","max_tokens":[1]}`},
		{"max_tokens object", `{"model":"m","max_tokens":{"v":1}}`},
		{"max_tokens above int64", `{"model":"m","max_tokens":9223372036854775808}`},
		{"max_tokens huge", `{"model":"m","max_tokens":100000000000000000000000000000}`},
		{"max_tokens null", `{"model":"m","max_tokens":null}`},
		{"max_completion_tokens null", `{"model":"m","max_completion_tokens":null}`},
		{"max_completion_tokens fraction", `{"model":"m","max_completion_tokens":2.5}`},
		{"max_completion_tokens zero", `{"model":"m","max_completion_tokens":0}`},

		{"stream string", `{"model":"m","stream":"true"}`},
		{"stream number", `{"model":"m","stream":1}`},
		{"n zero", `{"model":"m","n":0}`},
		{"n negative", `{"model":"m","n":-2}`},
		{"n fraction", `{"model":"m","n":1.5}`},
		{"n string", `{"model":"m","n":"1"}`},

		{"duplicate model", `{"model":"cheap","model":"dear"}`},
		{"duplicate max_tokens", `{"model":"m","max_tokens":10,"max_tokens":100000}`},
		{"duplicate max_completion_tokens", `{"model":"m","max_completion_tokens":10,"max_completion_tokens":100000}`},
		{"duplicate stream", `{"model":"m","stream":false,"stream":true}`},
		{"duplicate n", `{"model":"m","n":1,"n":5}`},
		{"duplicate null and value", `{"model":"m","n":null,"n":5}`},
		{"duplicate through escape", `{"model":"m","max_tokens":10,"max_tokens":100000}`},
		{"duplicate through escaped first letter", `{"model":"a","model":"b"}`},
		{"duplicate escaped both", `{"model":"m","n":1,"n":2}`},

		{"case variant alone", `{"model":"m","Max_Tokens":100000}`},
		{"case variant with exact", `{"model":"m","max_tokens":10,"MAX_TOKENS":100000}`},
		{"case variant of model", `{"model":"cheap","Model":"dear"}`},
		{"case variant of n", `{"model":"m","N":5}`},
		{"case variant of stream", `{"model":"m","STREAM":true}`},
		{"case variant of completion", `{"model":"m","Max_Completion_Tokens":100000}`},
		{"kelvin sign variant", "{\"model\":\"m\",\"max_toKens\":100000}"},
		{"long s variant", "{\"model\":\"m\",\"ſtream\":true}"},
		{"escaped case variant", `{"model":"m","Max_tokens":100000}`},
		{"nul in key", `{"model":"m","max_tokens\u0000":100000}`},
		{"nul in unknown key", `{"model":"m","x\u0000y":1}`},

		{"n_predict", `{"model":"m","max_tokens":10,"n_predict":100000}`},
		{"max_new_tokens", `{"model":"m","max_new_tokens":100000}`},
		{"best_of", `{"model":"m","best_of":5}`},
		{"n_predict case variant", `{"model":"m","N_Predict":100000}`},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			got, err := Inspect([]byte(tt.body))
			if err == nil {
				t.Fatalf("got %+v, want an error", got)
			}
			if len(tt.body) > 0 && strings.Contains(err.Error(), tt.body) {
				t.Errorf("error %q echoes the body", err)
			}
		})
	}
}

func TestInspectErrorsDoNotEchoBody(t *testing.T) {
	const secret = "SECRET-7f3a"
	bodies := []string{
		`{"model":"m","` + secret + `":1,}`,
		`{"model":"m","max_tokens":"` + secret + `"}`,
		`{"model":{"` + secret + `":1}}`,
		`{"model":"m","Max_Tokens":"` + secret + `"}`,
		`{"model":"` + secret + `"}` + secret,
		`{"model":"m","` + secret + `":` + secret + `}`,
	}
	for _, body := range bodies {
		_, err := Inspect([]byte(body))
		if err == nil {
			t.Errorf("Inspect(%s) succeeded", body)
			continue
		}
		if strings.Contains(err.Error(), "SECRET") {
			t.Errorf("Inspect(%s) error %q echoes the body", body, err)
		}
	}
}

func TestQuote(t *testing.T) {
	tbl := load(t, testPrices)
	tests := []struct {
		name   string
		req    Request
		amount string
		limit  int64
	}{
		{"one", Request{Model: "llama3.2:3b", Limit: 1, HasLimit: true, N: 1, HasMaxTokens: true}, "1000000", 512},
		{"at first boundary", Request{Model: "llama3.2:3b", Limit: 512, HasLimit: true, N: 1, HasMaxTokens: true}, "1000000", 512},
		{"one above first boundary", Request{Model: "llama3.2:3b", Limit: 513, HasLimit: true, N: 1, HasMaxTokens: true}, "5000000", 4096},
		{"at top", Request{Model: "llama3.2:3b", Limit: 4096, HasLimit: true, N: 1, HasMaxTokens: true}, "5000000", 4096},
		{"default tier", Request{Model: "other", Limit: 100, HasLimit: true, N: 1, HasMaxTokens: true}, "7", 100},
		{"zero N counts as one", Request{Model: "llama3.2:3b", Limit: 1, HasLimit: true, HasMaxTokens: true}, "1000000", 512},
		{"stream", Request{Model: "llama3.2:3b", Limit: 1, HasLimit: true, Stream: true, N: 1, HasMaxTokens: true}, "1000000", 512},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			body := []byte(`{"model":"x","max_tokens":1}`)
			q, err := tbl.Quote(tt.req, body)
			if err != nil {
				t.Fatal(err)
			}
			if q.Amount != tt.amount || q.Limit != tt.limit {
				t.Errorf("got %s at %d, want %s at %d", q.Amount, q.Limit, tt.amount, tt.limit)
			}
			if !bytes.Equal(q.Body, body) {
				t.Errorf("Body = %s, want it unchanged", q.Body)
			}
		})
	}
}

// A limit given only as max_completion_tokens is also sent as max_tokens, so
// an upstream that reads only max_tokens cannot generate without a limit.
func TestQuoteAddsMaxTokensToACompletionLimit(t *testing.T) {
	tbl := load(t, testPrices)
	tests := []struct {
		name, body, want string
	}{
		{"completion only", `{"model":"llama3.2:3b","max_completion_tokens":7}`, `{"max_tokens":7,"model":"llama3.2:3b","max_completion_tokens":7}`},
		{"max_tokens only", `{"model":"llama3.2:3b","max_tokens":7}`, `{"model":"llama3.2:3b","max_tokens":7}`},
		{"both", `{"model":"llama3.2:3b","max_tokens":3,"max_completion_tokens":7}`, `{"model":"llama3.2:3b","max_tokens":3,"max_completion_tokens":7}`},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			req, err := Inspect([]byte(tt.body))
			if err != nil {
				t.Fatal(err)
			}
			q, err := tbl.Quote(req, []byte(tt.body))
			if err != nil {
				t.Fatal(err)
			}
			if string(q.Body) != tt.want || q.Amount != "1000000" {
				t.Errorf("Body = %s at %s, want %s at 1000000", q.Body, q.Amount, tt.want)
			}
			// What is forwarded must still be a body the gateway would accept
			// and price the same way.
			again, err := Inspect(q.Body)
			if err != nil || again.Limit != req.Limit {
				t.Errorf("forwarded body reads as %+v (%v)", again, err)
			}
		})
	}
}

func TestQuoteErrors(t *testing.T) {
	tbl := load(t, testPrices)
	noDefault := load(t, `{"models":{"m":[{"max_output_tokens":10,"amount":"1"}]}}`)
	tests := []struct {
		name string
		tbl  Table
		req  Request
		want error
	}{
		{"one above top", tbl, Request{Model: "llama3.2:3b", Limit: 4097, HasLimit: true, N: 1}, ErrTooLarge},
		{"max int64", tbl, Request{Model: "llama3.2:3b", Limit: 9223372036854775807, HasLimit: true, N: 1}, ErrTooLarge},
		{"above default top", tbl, Request{Model: "other", Limit: 101, HasLimit: true, N: 1}, ErrTooLarge},
		{"own entry wins over default", tbl, Request{Model: "llama3.2:3b", Limit: 5000, HasLimit: true, N: 1}, ErrTooLarge},
		{"n 2", tbl, Request{Model: "llama3.2:3b", Limit: 1, HasLimit: true, N: 2}, ErrMultiple},
		{"n 2 without limit", tbl, Request{Model: "llama3.2:3b", N: 2}, ErrMultiple},
		{"unknown model", noDefault, Request{Model: "x", Limit: 1, HasLimit: true, N: 1}, ErrUnknownModel},
		{"unknown model without limit", noDefault, Request{Model: "x", N: 1}, ErrUnknownModel},
		{"case of model matters", noDefault, Request{Model: "M", Limit: 1, HasLimit: true, N: 1}, ErrUnknownModel},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			_, err := tt.tbl.Quote(tt.req, []byte(`{"model":"x"}`))
			if !errors.Is(err, tt.want) {
				t.Errorf("err = %v, want %v", err, tt.want)
			}
		})
	}

	if _, err := tbl.Quote(Request{Model: "llama3.2:3b", HasLimit: true, N: 1}, []byte(`{}`)); err == nil {
		t.Error("Quote accepted HasLimit with a zero limit")
	}
	for _, body := range []string{``, `  `, `[{"model":"m"}]`, `x{"model":"m"}`, `{`} {
		if _, err := tbl.Quote(Request{Model: "m", N: 1}, []byte(body)); err == nil {
			t.Errorf("Quote added a limit to %q", body)
		}
	}
}

func TestQuoteAddsLimit(t *testing.T) {
	tbl := load(t, testPrices)
	tests := []struct {
		name string
		body string
		want string
	}{
		{"model only", `{"model":"llama3.2:3b"}`, `{"max_tokens":4096,"model":"llama3.2:3b"}`},
		{"leading whitespace", " \n\t{ \"model\" : \"llama3.2:3b\" }\n", " \n\t{\"max_tokens\":4096, \"model\" : \"llama3.2:3b\" }\n"},
		{"brace on its own line", "{\n  \"model\": \"llama3.2:3b\"\n}", "{\"max_tokens\":4096,\n  \"model\": \"llama3.2:3b\"\n}"},
		{
			"everything else survives",
			`{"temperature":1.0,"seed":12345678901234567890123,"model":"llama3.2:3b","x":1,"x":2,"options":{"max_tokens":1},"stream":true,"messages":[{"role":"user","content":"{\"max_tokens\":1}"}],"weird":"é\/"}`,
			`{"max_tokens":4096,"temperature":1.0,"seed":12345678901234567890123,"model":"llama3.2:3b","x":1,"x":2,"options":{"max_tokens":1},"stream":true,"messages":[{"role":"user","content":"{\"max_tokens\":1}"}],"weird":"é\/"}`,
		},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			in := []byte(tt.body)
			orig := bytes.Clone(in)
			req, err := Inspect(in)
			if err != nil {
				t.Fatal(err)
			}
			q, err := tbl.Quote(req, in)
			if err != nil {
				t.Fatal(err)
			}
			if string(q.Body) != tt.want {
				t.Errorf("Body = %s\nwant   %s", q.Body, tt.want)
			}
			if q.Amount != "5000000" || q.Limit != 4096 {
				t.Errorf("got %s at %d", q.Amount, q.Limit)
			}
			if !bytes.Equal(in, orig) {
				t.Errorf("input changed to %s", in)
			}
			again, err := Inspect(q.Body)
			if err != nil {
				t.Fatalf("forwarded body does not inspect: %v", err)
			}
			if !again.HasLimit || again.Limit != 4096 || again.Model != req.Model {
				t.Errorf("forwarded body reads as %+v", again)
			}
		})
	}
}

func TestQuoteEmptyObject(t *testing.T) {
	// Inspect refuses a body without model, but Quote must still splice an
	// empty object into valid JSON.
	tbl := load(t, `{"models":{"*":[{"max_output_tokens":8,"amount":"1"}]}}`)
	for body, want := range map[string]string{`{}`: `{"max_tokens":8}`, ` { } `: ` {"max_tokens":8 } `} {
		q, err := tbl.Quote(Request{Model: "m", N: 1}, []byte(body))
		if err != nil {
			t.Fatal(err)
		}
		if string(q.Body) != want {
			t.Errorf("Quote(%q).Body = %q, want %q", body, q.Body, want)
		}
	}
}

func TestQuoteDoesNotWriteIntoSpareCapacity(t *testing.T) {
	tbl := load(t, testPrices)
	buf := make([]byte, 0, 256)
	buf = append(buf, `{"model":"llama3.2:3b"}`...)
	spare := buf[:cap(buf)]
	for i := len(buf); i < len(spare); i++ {
		spare[i] = 'z'
	}
	q, err := tbl.Quote(Request{Model: "llama3.2:3b", N: 1}, buf)
	if err != nil {
		t.Fatal(err)
	}
	if &q.Body[0] == &buf[0] {
		t.Error("Body aliases the input")
	}
	for i := len(buf); i < len(spare); i++ {
		if spare[i] != 'z' {
			t.Fatal("Quote wrote into the input's spare capacity")
		}
	}
}

func TestConcurrentReaders(t *testing.T) {
	tbl := load(t, testPrices)
	var wg sync.WaitGroup
	for range 8 {
		wg.Go(func() {
			for range 100 {
				body := []byte(`{"model":"llama3.2:3b"}`)
				req, err := Inspect(body)
				if err != nil {
					t.Error(err)
					return
				}
				if !tbl.Sells(req.Model) {
					t.Error("not sold")
					return
				}
				if _, err := tbl.Quote(req, body); err != nil {
					t.Error(err)
					return
				}
			}
		})
	}
	wg.Wait()
}
