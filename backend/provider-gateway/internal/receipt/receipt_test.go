package receipt

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// shared is the folder of the schema's own fixtures.
const shared = "../../../../packages/shared/fixtures"

// TestEncodeMatchesSharedFixtures encodes each valid usage.receipt fixture
// and compares the bytes with the canonical form the shared package expects.
func TestEncodeMatchesSharedFixtures(t *testing.T) {
	raw, err := os.ReadFile(filepath.Join(shared, "expected-canonical.json"))
	if err != nil {
		t.Skipf("shared fixtures are not here (the gateway was copied out of the repo): %v", err)
	}
	var expected map[string]struct {
		Canonical string `json:"canonical"`
	}
	if err := json.Unmarshal(raw, &expected); err != nil {
		t.Fatal(err)
	}
	seen := 0
	for name, want := range expected {
		if !strings.HasPrefix(name, "usage.receipt/valid/") {
			continue
		}
		seen++
		fixture, err := os.ReadFile(filepath.Join(shared, name))
		if err != nil {
			t.Fatal(err)
		}
		var f struct {
			GrantID   string `json:"grantId"`
			Provider  string `json:"provider"`
			TxID      string `json:"txId"`
			Model     string `json:"model"`
			ModelHash string `json:"modelHash"`
			Seed      int64  `json:"seed"`
			TokensIn  int64  `json:"tokensIn"`
			TokensOut int64  `json:"tokensOut"`
			Amount    string `json:"amount"`
			ReqHash   string `json:"reqHash"`
			ResHash   string `json:"resHash"`
		}
		if err := json.Unmarshal(fixture, &f); err != nil {
			t.Fatal(err)
		}
		got, err := Receipt(f).Encode()
		if err != nil {
			t.Errorf("%s: %v", name, err)
			continue
		}
		if string(got) != want.Canonical {
			t.Errorf("%s:\n got  %s\n want %s", name, got, want.Canonical)
		}
	}
	if seen == 0 {
		t.Error("no usage.receipt fixtures found")
	}
}

func valid() Receipt {
	return Receipt{
		Provider:  "node-1.probono.eth",
		TxID:      "0.0.1001-1796375473-000000001",
		Model:     "llama",
		ModelHash: UnknownModelHash,
		Amount:    "1000000",
		ReqHash:   strings.Repeat("a", 64),
		ResHash:   strings.Repeat("b", 64),
	}
}

func TestEncodeEscapesLikeRFC8785(t *testing.T) {
	r := valid()
	r.Model = "a\"b\\c\n<&>\u2028é\x01"
	got, err := r.Encode()
	if err != nil {
		t.Fatal(err)
	}
	want := `"model":"a\"b\\c\n<&>` + "\u2028é" + `\u0001"`
	if !strings.Contains(string(got), want) {
		t.Errorf("got %s, want it to contain %s", got, want)
	}
	var back map[string]any
	if err := json.Unmarshal(got, &back); err != nil || back["model"] != r.Model {
		t.Errorf("does not read back: %v, model = %q", err, back["model"])
	}
}

func TestEncodeRefuses(t *testing.T) {
	tests := map[string]func(*Receipt){
		"provider":         func(r *Receipt) { r.Provider = "Node.eth" },
		"provider not eth": func(r *Receipt) { r.Provider = "node.example.org" },
		"tx ID in SDK form": func(r *Receipt) {
			r.TxID = "0.0.1001@1796375473.000000001"
		},
		"empty model":     func(r *Receipt) { r.Model = "" },
		"long model":      func(r *Receipt) { r.Model = strings.Repeat("m", 65) },
		"model not UTF-8": func(r *Receipt) { r.Model = "a\xffb" },
		"model hash":      func(r *Receipt) { r.ModelHash = "00" },
		"upper-case hash": func(r *Receipt) { r.ReqHash = strings.Repeat("A", 64) },
		"amount":          func(r *Receipt) { r.Amount = "01" },
		"negative tokens": func(r *Receipt) { r.TokensIn = -1 },
		"huge seed":       func(r *Receipt) { r.Seed = 1 << 53 },
		"grant ID":        func(r *Receipt) { r.GrantID = "ab" },
	}
	for name, breakIt := range tests {
		r := valid()
		breakIt(&r)
		if got, err := r.Encode(); err == nil {
			t.Errorf("%s: encoded as %s", name, got)
		}
	}
	// 64 four-byte characters are within the schema's 64 code points.
	r := valid()
	r.Model = strings.Repeat("\U0001F600", 64)
	if _, err := r.Encode(); err != nil {
		t.Errorf("64 code points: %v", err)
	}
}

func TestMirrorTxID(t *testing.T) {
	tests := map[string]string{
		"0.0.1001@1796375473.285836711":   "0.0.1001-1796375473-285836711",
		"0.0.1001@1796375473.1":           "0.0.1001-1796375473-000000001",
		"0.0.1001@1796375473.000000000":   "0.0.1001-1796375473-000000000",
		"0.0.1001@0.5":                    "0.0.1001-0-000000005",
		"0.0.1001@1796375473":             "",
		"0.0.1001-1796375473-000000001":   "",
		"0.0.0@1796375473.1":              "",
		"1.0.1001@1796375473.1":           "",
		"0.0.1001@1796375473.1?scheduled": "",
	}
	for in, want := range tests {
		got, ok := MirrorTxID(in)
		if got != want || ok != (want != "") {
			t.Errorf("MirrorTxID(%q) = %q, %v; want %q", in, got, ok, want)
		}
	}
}

func TestBuild(t *testing.T) {
	request := `{"model":"llama","seed":42,"max_tokens":256,"messages":[{"role":"user","content":"hi"}]}`
	answer := `{"choices":[{"index":0,"message":{"role":"assistant","content":"Hello <there>"}}],"usage":{"prompt_tokens":14,"completion_tokens":25,"total_tokens":39}}`
	got, err := Build("node-1.probono.eth", Call{
		Transaction: "0.0.1001@1796375473.1",
		Model:       "llama",
		Amount:      "1000000",
		Request:     []byte(request),
		Answer:      []byte(answer),
		ContentType: "application/json; charset=utf-8",
	})
	if err != nil {
		t.Fatal(err)
	}
	want := Receipt{
		Provider:  "node-1.probono.eth",
		TxID:      "0.0.1001-1796375473-000000001",
		Model:     "llama",
		ModelHash: UnknownModelHash,
		Seed:      42,
		TokensIn:  14,
		TokensOut: 25,
		Amount:    "1000000",
		ReqHash:   sha256Hex([]byte(request)),
		ResHash:   sha256Hex([]byte("Hello <there>")),
	}
	if got != want {
		t.Errorf("Build = %+v\nwant    %+v", got, want)
	}
	if _, err := got.Encode(); err != nil {
		t.Errorf("Encode: %v", err)
	}
	if _, err := Build("node-1.probono.eth", Call{Transaction: "nonsense"}); err == nil {
		t.Error("a malformed transaction ID was accepted")
	}
}

func TestBuildReadsWhatItCan(t *testing.T) {
	empty := sha256Hex(nil)
	tests := []struct {
		name, request, answer, contentType string
		seed, in, out                      int64
		resHash                            string
	}{
		{name: "no seed, no usage", request: `{"model":"m"}`, answer: `{"choices":[{"message":{"content":"x"}}]}`,
			resHash: sha256Hex([]byte("x"))},
		{name: "seed that is not a count", request: `{"seed":-3}`, answer: `{"choices":[]}`, resHash: empty},
		{name: "fractional seed", request: `{"seed":1.5}`, answer: `{}`, resHash: empty},
		{name: "null content with a tool call", request: `{"seed":7}`,
			answer: `{"choices":[{"message":{"content":null,"tool_calls":[{}]}}],"usage":{"prompt_tokens":3,"completion_tokens":4}}`,
			seed:   7, in: 3, out: 4, resHash: empty},
		{name: "content parts", request: `{}`, answer: `{"choices":[{"message":{"content":[{"type":"text","text":"x"}]}}]}`, resHash: empty},
		{name: "not JSON", request: `{}`, answer: `<html>`, resHash: empty},
		{name: "second choice first in the array", request: `{}`,
			answer:  `{"choices":[{"index":1,"message":{"content":"b"}},{"index":0,"message":{"content":"a"}}]}`,
			resHash: sha256Hex([]byte("a"))},
		{name: "stream", request: `{"stream":true}`, contentType: "text/event-stream; charset=utf-8",
			answer: "data: {\"choices\":[{\"index\":0,\"delta\":{\"role\":\"assistant\",\"content\":\"\"}}]}\n\n" +
				"data: {\"choices\":[{\"index\":0,\"delta\":{\"content\":\"Hel\"}}]}\r\n\r\n" +
				": comment\n\n" +
				"data:{\"choices\":[{\"index\":0,\"delta\":{\"content\":\"lo\"}}]}\n\n" +
				"data: {\"choices\":[],\"usage\":{\"prompt_tokens\":5,\"completion_tokens\":2}}\n\n" +
				"data: [DONE]\n\n",
			in: 5, out: 2, resHash: sha256Hex([]byte("Hello"))},
	}
	for _, tt := range tests {
		got, err := Build("node-1.probono.eth", Call{
			Transaction: "0.0.1001@1796375473.1", Model: "m", Amount: "1",
			Request: []byte(tt.request), Answer: []byte(tt.answer), ContentType: tt.contentType,
		})
		if err != nil {
			t.Errorf("%s: %v", tt.name, err)
			continue
		}
		if got.Seed != tt.seed || got.TokensIn != tt.in || got.TokensOut != tt.out || got.ResHash != tt.resHash {
			t.Errorf("%s: seed %d, tokens %d/%d, resHash %s", tt.name, got.Seed, got.TokensIn, got.TokensOut, got.ResHash)
		}
	}
}
