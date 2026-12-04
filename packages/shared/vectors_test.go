package shared

import (
	"encoding/base64"
	"encoding/json"
	"errors"
	"os"
	"testing"
)

type namedInput struct {
	Name  string          `json:"name"`
	Input json.RawMessage `json:"input"`
}

type canonicalVectors struct {
	Canonical []struct {
		namedInput
		Canonical string `json:"canonical"`
		SHA256    string `json:"sha256"`
	} `json:"canonical"`
	Rejected    []namedInput `json:"rejected"`
	NumberForms []struct {
		JSON      string `json:"json"`
		Canonical string `json:"canonical"`
	} `json:"numberForms"`
	Requests []struct {
		namedInput
		Canonical string `json:"canonical"`
		ReqHash   string `json:"reqHash"`
	} `json:"requests"`
	InvalidRequests []namedInput `json:"invalidRequests"`
	Responses       []struct {
		Name    string `json:"name"`
		Output  string `json:"output"`
		ResHash string `json:"resHash"`
	} `json:"responses"`
}

func loadVectors(t *testing.T, file string, into any) {
	t.Helper()
	raw, err := os.ReadFile("vectors/" + file)
	if err != nil {
		t.Fatal(err)
	}
	if err := json.Unmarshal(raw, into); err != nil {
		t.Fatal(err)
	}
}

func decodeInput(t *testing.T, raw json.RawMessage) any {
	t.Helper()
	value, err := decodeJSON(raw)
	if err != nil {
		t.Fatal(err)
	}
	return value
}

func TestCanonicalVectors(t *testing.T) {
	var vectors canonicalVectors
	loadVectors(t, "canonical.json", &vectors)
	if len(vectors.Canonical) < 10 {
		t.Fatalf("only %d canonical vectors", len(vectors.Canonical))
	}
	for _, v := range vectors.Canonical {
		t.Run(v.Name, func(t *testing.T) {
			got, err := Canonicalize(decodeInput(t, v.Input))
			if err != nil {
				t.Fatal(err)
			}
			if got != v.Canonical {
				t.Fatalf("\n got  %q\n want %q", got, v.Canonical)
			}
			if SHA256Hex([]byte(got)) != v.SHA256 {
				t.Fatal("hash differs")
			}
		})
	}
	for _, v := range vectors.Rejected {
		t.Run("rejects "+v.Name, func(t *testing.T) {
			if _, err := Canonicalize(decodeInput(t, v.Input)); !errors.Is(err, ErrNotCanonicalizable) {
				t.Fatalf("expected ErrNotCanonicalizable, got %v", err)
			}
		})
	}
	for _, v := range vectors.NumberForms {
		t.Run("reads "+v.JSON, func(t *testing.T) {
			got, err := Canonicalize(decodeInput(t, json.RawMessage(v.JSON)))
			if err != nil || got != v.Canonical {
				t.Fatalf("got %q, %v", got, err)
			}
		})
	}
}

func TestCanonicalizeTypedValues(t *testing.T) {
	got, err := Canonicalize(map[string]any{"b": int64(2), "a": 1, "c": 3.0, "s": []any{"<&>"}})
	if err != nil || got != `{"a":1,"b":2,"c":3,"s":["<&>"]}` {
		t.Fatalf("got %q, %v", got, err)
	}
	if _, err := Canonicalize(struct{ S string }{"\xff"}); !errors.Is(err, ErrNotCanonicalizable) {
		t.Fatalf("struct with invalid UTF-8 accepted: %v", err)
	}
	if _, err := Canonicalize(int64(1 << 53)); !errors.Is(err, ErrNotCanonicalizable) {
		t.Fatalf("unsafe int64 accepted: %v", err)
	}
}

func TestRequestAndResponseHashes(t *testing.T) {
	var vectors canonicalVectors
	loadVectors(t, "canonical.json", &vectors)
	for _, v := range vectors.Requests {
		t.Run("ReqHashJSON "+v.Name, func(t *testing.T) {
			got, err := ReqHashJSON(v.Input)
			if err != nil || got != v.ReqHash {
				t.Fatalf("got %s, %v", got, err)
			}
		})
		t.Run("ReqHash "+v.Name, func(t *testing.T) {
			var request InferenceRequest
			if err := json.Unmarshal(v.Input, &request); err != nil {
				t.Fatal(err)
			}
			got, err := ReqHash(request)
			if err != nil || got != v.ReqHash {
				t.Fatalf("got %s, %v", got, err)
			}
		})
	}
	for _, v := range vectors.InvalidRequests {
		t.Run("ReqHashJSON refuses "+v.Name, func(t *testing.T) {
			if _, err := ReqHashJSON(v.Input); !errors.Is(err, ErrInvalidRequest) {
				t.Fatalf("expected ErrInvalidRequest, got %v", err)
			}
		})
	}
	for _, v := range vectors.Responses {
		t.Run("ResHash "+v.Name, func(t *testing.T) {
			if got := ResHash(v.Output); got != v.ResHash {
				t.Fatalf("got %s", got)
			}
		})
	}
	if _, err := ReqHash(InferenceRequest{Model: "m", Template: "t", Temperature: 1}); !errors.Is(err, ErrInvalidRequest) {
		t.Fatalf("temperature 1 accepted: %v", err)
	}
	if got, err := ReqHash(InferenceRequest{Model: "m", Template: "t"}); err != nil || got != SHA256Hex([]byte(`{"maxTokens":0,"messages":[],"model":"m","seed":0,"temperature":0,"template":"t"}`)) {
		t.Fatalf("nil messages not hashed as an empty list: %s, %v", got, err)
	}
}

func TestWireVectors(t *testing.T) {
	var vectors []struct {
		Name   string `json:"name"`
		Base64 string `json:"base64"`
		Expect string `json:"expect"`
	}
	loadVectors(t, "wire.json", &vectors)
	for _, v := range vectors {
		t.Run(v.Name, func(t *testing.T) {
			raw, err := base64.StdEncoding.DecodeString(v.Base64)
			if err != nil {
				t.Fatal(err)
			}
			_, err = DecodeMessage(raw)
			if v.Expect == "ok" {
				if err != nil {
					t.Fatalf("expected ok, got %v", err)
				}
				return
			}
			if got := reasonOf(err); string(got) != v.Expect {
				t.Fatalf("expected %s, got %q (%v)", v.Expect, got, err)
			}
		})
	}
}

func TestGrantClosedWithoutRefundsEncodesAnEmptyList(t *testing.T) {
	encoded, err := EncodeMessage(GrantClosed{V: 1, Type: "grant.closed", GrantID: "g-0001", Spent: "0"})
	if err != nil || string(encoded) != `{"grantId":"g-0001","refunds":[],"spent":"0","type":"grant.closed","v":1}` {
		t.Fatalf("got %s, %v", encoded, err)
	}
}
