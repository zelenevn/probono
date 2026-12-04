package x402

import (
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"reflect"
	"strings"
	"sync"
	"testing"
	"time"
)

var testTxBytes = []byte("signed hedera transaction bytes, long enough to be told apart \xff\xfe")

var testTx = base64.StdEncoding.EncodeToString(testTxBytes)

// rejectionBody is the answer recorded in decision 0001, "Rejection bodies".
const rejectionBody = `{"isValid":false,"invalidReason":"invalid_exact_hedera_payload_signature_invalid","invalidMessage":"signature_invalid: payer 0.0.11719024 did not sign the transaction","payer":"0.0.11719024"}`

func testRequirements() Requirements {
	return Requirements{
		Scheme:            "exact",
		Network:           "hedera:testnet",
		Asset:             "0.0.429274",
		Amount:            "1500",
		PayTo:             "0.0.11700642",
		MaxTimeoutSeconds: 60,
		Extra:             map[string]any{"feePayer": "0.0.7162784"},
	}
}

func testPayload() Payload {
	return Payload{
		X402Version: Version,
		Resource:    &Resource{URL: "https://provider.example/v1/chat/completions", MimeType: "application/json"},
		Accepted:    testRequirements(),
		Payload:     json.RawMessage(`{"transaction":"` + testTx + `"}`),
	}
}

func header(t *testing.T, v any) string {
	t.Helper()
	h, err := EncodeHeader(v)
	if err != nil {
		t.Fatal(err)
	}
	return h
}

// rawHeader encodes JSON text that EncodeHeader could not produce.
func rawHeader(jsonText string) string {
	return base64.StdEncoding.EncodeToString([]byte(jsonText))
}

func payloadJSON(inner string) string {
	return `{"x402Version":2,"accepted":{"scheme":"exact","network":"hedera:testnet","asset":"0.0.0","amount":"1","payTo":"0.0.2","maxTimeoutSeconds":60,"extra":{"feePayer":"0.0.3"}},"payload":` + inner + `}`
}

func TestEncodeHeader(t *testing.T) {
	got := header(t, Required{
		X402Version: Version,
		Resource:    Resource{URL: "https://provider.example/v1/chat/completions"},
		Accepts:     []Requirements{testRequirements()},
	})
	raw, err := base64.StdEncoding.DecodeString(got)
	if err != nil {
		t.Fatal(err)
	}
	want := `{"x402Version":2,"resource":{"url":"https://provider.example/v1/chat/completions"},"accepts":[{"scheme":"exact","network":"hedera:testnet","asset":"0.0.429274","amount":"1500","payTo":"0.0.11700642","maxTimeoutSeconds":60,"extra":{"feePayer":"0.0.7162784"}}]}`
	if string(raw) != want {
		t.Errorf("header JSON = %s\nwant %s", raw, want)
	}
	if _, err := EncodeHeader(make(chan int)); err == nil {
		t.Error("a value that is not JSON was encoded")
	}
}

func TestSettleResultWireShape(t *testing.T) {
	raw, err := json.Marshal(SettleResult{Success: true, Payer: "0.0.11719024", Transaction: "0.0.7162784@1796332297.848847021", Network: "hedera:testnet"})
	if err != nil {
		t.Fatal(err)
	}
	want := `{"success":true,"payer":"0.0.11719024","transaction":"0.0.7162784@1796332297.848847021","network":"hedera:testnet"}`
	if string(raw) != want {
		t.Errorf("SettleResult JSON = %s\nwant %s", raw, want)
	}
}

func TestDecodePayloadRoundTrip(t *testing.T) {
	want := testPayload()
	h := header(t, want)
	for name, h := range map[string]string{"padded": h, "unpadded": strings.TrimRight(h, "=")} {
		got, err := DecodePayload(h)
		if err != nil {
			t.Fatalf("%s: %v", name, err)
		}
		if !reflect.DeepEqual(got, want) {
			t.Errorf("%s: got %+v\nwant %+v", name, got, want)
		}
		if !testRequirements().Matches(got.Accepted) {
			t.Errorf("%s: decoded requirements do not match the gateway's own", name)
		}
	}
}

func TestDecodePayloadRewritesInnerPayload(t *testing.T) {
	other := base64.StdEncoding.EncodeToString([]byte("another transaction"))
	tests := []struct {
		name  string
		inner string
		want  string
		tx    []byte
	}{
		{
			"duplicate key, last wins as in JSON.parse",
			`{"transaction":"` + other + `","transaction":"` + testTx + `"}`,
			`{"transaction":"` + testTx + `"}`,
			testTxBytes,
		},
		{
			"differently cased key is not the transaction",
			`{"transaction":"` + testTx + `","Transaction":"` + other + `"}`,
			`{"Transaction":"` + other + `","transaction":"` + testTx + `"}`,
			testTxBytes,
		},
		{
			"escaped text and other fields",
			`{ "note": [1, 2], "transaction": "abcd" }`,
			`{"note":[1,2],"transaction":"abcd"}`,
			[]byte("i\xb7\x1d"),
		},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			p, err := DecodePayload(rawHeader(payloadJSON(tt.inner)))
			if err != nil {
				t.Fatal(err)
			}
			if string(p.Payload) != tt.want {
				t.Errorf("payload = %s, want %s", p.Payload, tt.want)
			}
			sum := sha256.Sum256(tt.tx)
			if got := p.Fingerprint(); got != hex.EncodeToString(sum[:]) {
				t.Errorf("Fingerprint = %s, want the hash of %q", got, tt.tx)
			}
		})
	}
}

func TestDecodePayloadErrors(t *testing.T) {
	v1 := testPayload()
	v1.X402Version = 1
	tests := []struct {
		name   string
		header string
		want   string
	}{
		{"empty", "", "not a JSON payment payload"},
		{"not base64", "%%%" + testTx, "not Base64"},
		{"url alphabet", strings.NewReplacer("+", "-", "/", "_").Replace(rawHeader(`{"x402Version":2,"payload":{"transaction":"` + testTx + `"},"pad":"??>>"}`)), "not Base64"},
		{"not json", rawHeader(testTx), "not a JSON payment payload"},
		{"json array", rawHeader(`[]`), "not a JSON payment payload"},
		{"wrong field type", rawHeader(`{"x402Version":"` + testTx + `"}`), "not a JSON payment payload"},
		{"version 1", header(t, v1), "unsupported x402Version 1"},
		{"no version", rawHeader(`{"payload":{"transaction":"` + testTx + `"}}`), "unsupported x402Version 0"},
		{"no payload", rawHeader(`{"x402Version":2}`), "not a JSON object"},
		{"payload null", rawHeader(payloadJSON(`null`)), "not a JSON object"},
		{"payload string", rawHeader(payloadJSON(`"` + testTx + `"`)), "not a JSON object"},
		{"no transaction", rawHeader(payloadJSON(`{}`)), "no transaction string"},
		{"only a differently cased key", rawHeader(payloadJSON(`{"Transaction":"` + testTx + `"}`)), "no transaction string"},
		{"transaction null", rawHeader(payloadJSON(`{"transaction":null}`)), "no transaction string"},
		{"transaction number", rawHeader(payloadJSON(`{"transaction":12345678}`)), "no transaction string"},
		{"transaction empty", rawHeader(payloadJSON(`{"transaction":""}`)), "no transaction string"},
		{"transaction of zero bytes", rawHeader(payloadJSON(`{"transaction":"===="}`)), "not canonical standard Base64"},
		{"transaction not base64", rawHeader(payloadJSON(`{"transaction":"!!` + testTx + `"}`)), "not canonical standard Base64"},
		{"transaction url alphabet", rawHeader(payloadJSON(`{"transaction":"-_-_"}`)), "not canonical standard Base64"},
		{"transaction with line break", rawHeader(payloadJSON(`{"transaction":"` + testTx[:8] + `\n` + testTx[8:] + `"}`)), "not canonical standard Base64"},
		{"transaction with trailing bits", rawHeader(payloadJSON(`{"transaction":"YWJjZB=="}`)), "not canonical standard Base64"},
		{"transaction with data after padding", rawHeader(payloadJSON(`{"transaction":"YWJjZA==YWJj"}`)), "not canonical standard Base64"},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			p, err := DecodePayload(tt.header)
			if err == nil {
				t.Fatalf("accepted: %+v", p)
			}
			if !strings.Contains(err.Error(), tt.want) {
				t.Errorf("err = %v, want it to mention %q", err, tt.want)
			}
			assertNoPayment(t, err)
			if strings.Contains(err.Error(), tt.header) && tt.header != "" {
				t.Errorf("err quotes the header: %v", err)
			}
		})
	}
}

func TestMatches(t *testing.T) {
	// fromJSON is what a client's copy looks like after DecodePayload.
	fromJSON := func(t *testing.T, r Requirements) Requirements {
		t.Helper()
		raw, err := json.Marshal(r)
		if err != nil {
			t.Fatal(err)
		}
		var out Requirements
		if err := json.Unmarshal(raw, &out); err != nil {
			t.Fatal(err)
		}
		return out
	}
	rich := func() Requirements {
		r := testRequirements()
		r.Extra = map[string]any{
			"feePayer": "0.0.7162784",
			"limit":    7,
			"ratio":    0.5,
			"methods":  []string{"cryptoTransfer", "transferExecutor"},
			"nested":   map[string]int{"a": 1},
			"flag":     true,
			"none":     nil,
		}
		return r
	}

	tests := []struct {
		name   string
		own    Requirements
		change func(*Requirements)
		want   bool
	}{
		{"identical", testRequirements(), func(*Requirements) {}, true},
		{"scheme", testRequirements(), func(r *Requirements) { r.Scheme = "upto" }, false},
		{"network", testRequirements(), func(r *Requirements) { r.Network = "hedera:mainnet" }, false},
		{"asset", testRequirements(), func(r *Requirements) { r.Asset = "0.0.0" }, false},
		{"amount", testRequirements(), func(r *Requirements) { r.Amount = "1499" }, false},
		{"amount spelled differently", testRequirements(), func(r *Requirements) { r.Amount = "1500.0" }, false},
		{"payTo", testRequirements(), func(r *Requirements) { r.PayTo = "0.0.11719024" }, false},
		{"maxTimeoutSeconds", testRequirements(), func(r *Requirements) { r.MaxTimeoutSeconds = 61 }, false},
		{"extra value", testRequirements(), func(r *Requirements) { r.Extra["feePayer"] = "0.0.9185802" }, false},
		{"extra value type", testRequirements(), func(r *Requirements) { r.Extra["feePayer"] = 7162784 }, false},
		{"extra key added", testRequirements(), func(r *Requirements) { r.Extra["memo"] = "x" }, false},
		{"extra key removed", testRequirements(), func(r *Requirements) { delete(r.Extra, "feePayer") }, false},
		{"extra nil", testRequirements(), func(r *Requirements) { r.Extra = nil }, false},
		{"extra key renamed", testRequirements(), func(r *Requirements) { r.Extra = map[string]any{"FeePayer": "0.0.7162784"} }, false},
		{"go types against json types", rich(), func(*Requirements) {}, true},
		{"nested value", rich(), func(r *Requirements) { r.Extra["nested"] = map[string]any{"a": 2.0} }, false},
		{"list order", rich(), func(r *Requirements) { r.Extra["methods"] = []any{"transferExecutor", "cryptoTransfer"} }, false},
		{"number", rich(), func(r *Requirements) { r.Extra["limit"] = 7.5 }, false},
		{"null against missing", rich(), func(r *Requirements) { delete(r.Extra, "none") }, false},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			accepted := fromJSON(t, tt.own)
			tt.change(&accepted)
			if got := tt.own.Matches(accepted); got != tt.want {
				t.Errorf("Matches = %v, want %v", got, tt.want)
			}
			if got := accepted.Matches(tt.own); got != tt.want {
				t.Errorf("reversed Matches = %v, want %v", got, tt.want)
			}
		})
	}

	t.Run("nil and empty extra are equal", func(t *testing.T) {
		a, b := testRequirements(), testRequirements()
		a.Extra, b.Extra = nil, map[string]any{}
		if !a.Matches(b) || !b.Matches(a) || !a.Matches(a) {
			t.Error("nil and empty Extra differ")
		}
	})
	t.Run("extra that is not JSON never matches", func(t *testing.T) {
		a := testRequirements()
		a.Extra = map[string]any{"feePayer": make(chan int)}
		if a.Matches(a) {
			t.Error("matched")
		}
	})
}

func TestFingerprint(t *testing.T) {
	sum := sha256.Sum256(testTxBytes)
	want := hex.EncodeToString(sum[:])

	p := testPayload()
	if got := p.Fingerprint(); got != want {
		t.Errorf("Fingerprint = %s, want %s", got, want)
	}

	t.Run("same bytes, same fingerprint", func(t *testing.T) {
		unpadded := strings.TrimRight(testTx, "=")
		if unpadded == testTx {
			t.Fatal("the test transaction needs padding for this case")
		}
		for _, inner := range []string{
			`{"transaction":"` + unpadded + `"}`,
			`{ "transaction" : "` + testTx + `", "other": 1 }`,
		} {
			decoded, err := DecodePayload(rawHeader(payloadJSON(inner)))
			if err != nil {
				t.Fatalf("%s: %v", inner, err)
			}
			if got := decoded.Fingerprint(); got != want {
				t.Errorf("%s: Fingerprint = %s, want %s", inner, got, want)
			}
		}
	})

	t.Run("other bytes, other fingerprint", func(t *testing.T) {
		other := testPayload()
		other.Payload = json.RawMessage(`{"transaction":"` + base64.StdEncoding.EncodeToString(append([]byte{0}, testTxBytes...)) + `"}`)
		if other.Fingerprint() == want {
			t.Error("different transactions share a fingerprint")
		}
	})

	t.Run("does not depend on the rest of the payload", func(t *testing.T) {
		other := testPayload()
		other.Resource = nil
		other.Accepted.Amount = "1"
		if other.Fingerprint() != want {
			t.Error("fingerprint changed with fields outside the transaction")
		}
	})

	t.Run("without a transaction", func(t *testing.T) {
		seen := map[string]string{}
		for _, raw := range []string{``, `null`, `{}`, `[]`, `{"transaction":""}`, `{"transaction":"!!!"}`, `{"transaction":7}`, `{"transaction":"YWJjZB=="}`} {
			got := Payload{Payload: json.RawMessage(raw)}.Fingerprint()
			if !strings.HasPrefix(got, "invalid:") || len(got) == sha256.Size*2 {
				t.Errorf("%q: Fingerprint = %q, which could be taken for a real one", raw, got)
			}
			if prev, ok := seen[got]; ok {
				t.Errorf("%q and %q share the fingerprint %q", prev, raw, got)
			}
			seen[got] = raw
		}
	})
}

// recorded is one request the fake facilitator received.
type recorded struct {
	method      string
	path        string
	contentType string
	body        string
}

type fakeFacilitator struct {
	mu       sync.Mutex
	requests []recorded
	status   int
	body     string
}

func (f *fakeFacilitator) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	body, _ := io.ReadAll(r.Body)
	f.mu.Lock()
	f.requests = append(f.requests, recorded{r.Method, r.URL.Path, r.Header.Get("Content-Type"), string(body)})
	f.mu.Unlock()
	w.WriteHeader(f.status)
	io.WriteString(w, f.body)
}

func newFake(t *testing.T, status int, body string) (*fakeFacilitator, *Facilitator) {
	t.Helper()
	fake := &fakeFacilitator{status: status, body: body}
	srv := httptest.NewServer(fake)
	t.Cleanup(srv.Close)
	return fake, NewFacilitator(srv.URL, srv.Client())
}

func (f *fakeFacilitator) only(t *testing.T) recorded {
	t.Helper()
	f.mu.Lock()
	defer f.mu.Unlock()
	if len(f.requests) != 1 {
		t.Fatalf("facilitator got %d requests, want 1", len(f.requests))
	}
	return f.requests[0]
}

func assertNoPayment(t *testing.T, err error) {
	t.Helper()
	if err == nil {
		return
	}
	for _, secret := range []string{testTx, testTx[:16], strings.TrimRight(testTx, "=")} {
		if strings.Contains(err.Error(), secret) {
			t.Errorf("error contains the transaction: %v", err)
			return
		}
	}
}

func TestRequestShape(t *testing.T) {
	// The client's copy differs from the gateway's requirements: only the
	// gateway's may be sent as paymentRequirements.
	p := testPayload()
	p.Accepted.Amount = "1"
	p.Accepted.PayTo = "0.0.666"
	own := testRequirements()

	want := `{"x402Version":2,` +
		`"paymentPayload":{"x402Version":2,"resource":{"url":"https://provider.example/v1/chat/completions","mimeType":"application/json"},` +
		`"accepted":{"scheme":"exact","network":"hedera:testnet","asset":"0.0.429274","amount":"1","payTo":"0.0.666","maxTimeoutSeconds":60,"extra":{"feePayer":"0.0.7162784"}},` +
		`"payload":{"transaction":"` + testTx + `"}},` +
		`"paymentRequirements":{"scheme":"exact","network":"hedera:testnet","asset":"0.0.429274","amount":"1500","payTo":"0.0.11700642","maxTimeoutSeconds":60,"extra":{"feePayer":"0.0.7162784"}}}`

	calls := []struct {
		path string
		body string
		call func(*Facilitator) error
	}{
		{"/verify", `{"isValid":true,"payer":"0.0.11719024"}`, func(f *Facilitator) error {
			_, err := f.Verify(context.Background(), p, own)
			return err
		}},
		{"/settle", `{"success":true,"transaction":"0.0.7162784@1796332297.848847021","network":"hedera:testnet"}`, func(f *Facilitator) error {
			_, err := f.Settle(context.Background(), p, own)
			return err
		}},
	}
	for _, c := range calls {
		t.Run(c.path, func(t *testing.T) {
			fake, f := newFake(t, http.StatusOK, c.body)
			if err := c.call(f); err != nil {
				t.Fatal(err)
			}
			got := fake.only(t)
			if got.method != http.MethodPost || got.path != c.path || got.contentType != "application/json" {
				t.Errorf("request = %s %s, Content-Type %q", got.method, got.path, got.contentType)
			}
			if got.body != want {
				t.Errorf("body = %s\nwant   %s", got.body, want)
			}
			var sent struct {
				PaymentRequirements Requirements `json:"paymentRequirements"`
			}
			if err := json.Unmarshal([]byte(got.body), &sent); err != nil {
				t.Fatal(err)
			}
			if !own.Matches(sent.PaymentRequirements) || p.Accepted.Matches(sent.PaymentRequirements) {
				t.Errorf("paymentRequirements = %+v, want the gateway's own", sent.PaymentRequirements)
			}
		})
	}
}

func TestBaseURLTrailingSlash(t *testing.T) {
	for _, suffix := range []string{"", "/", "//", "/facilitator", "/facilitator/"} {
		fake := &fakeFacilitator{status: http.StatusOK, body: `{"isValid":true}`}
		srv := httptest.NewServer(fake)
		f := NewFacilitator(srv.URL+suffix, nil)
		if _, err := f.Verify(context.Background(), testPayload(), testRequirements()); err != nil {
			t.Errorf("%q: %v", suffix, err)
		}
		want := strings.TrimRight(suffix, "/") + "/verify"
		if got := fake.only(t).path; got != want {
			t.Errorf("%q: path = %q, want %q", suffix, got, want)
		}
		srv.Close()
	}
}

func TestVerify(t *testing.T) {
	tests := []struct {
		name    string
		status  int
		body    string
		want    VerifyResult
		wantErr string
	}{
		{"valid", 200, `{"isValid":true,"payer":"0.0.11719024"}`, VerifyResult{IsValid: true, Payer: "0.0.11719024"}, ""},
		{"rejection from decision 0001", 200, rejectionBody, VerifyResult{
			InvalidReason:  "invalid_exact_hedera_payload_signature_invalid",
			InvalidMessage: "signature_invalid: payer 0.0.11719024 did not sign the transaction",
			Payer:          "0.0.11719024",
		}, ""},
		{"rejection without a reason", 200, `{"isValid":false}`, VerifyResult{}, ""},
		{"rejection on a 4xx", 400, rejectionBody, VerifyResult{
			InvalidReason:  "invalid_exact_hedera_payload_signature_invalid",
			InvalidMessage: "signature_invalid: payer 0.0.11719024 did not sign the transaction",
			Payer:          "0.0.11719024",
		}, ""},
		{"4xx claiming valid", 400, `{"isValid":true,"invalidReason":"x"}`, VerifyResult{}, "HTTP 400"},
		{"4xx without a reason", 400, `{"isValid":false}`, VerifyResult{}, "HTTP 400"},
		{"4xx with another body", 404, `{"error":"not found"}`, VerifyResult{}, `HTTP 404: "{\"error\":\"not found\"}"`},
		{"rejection on a 5xx", 500, rejectionBody, VerifyResult{}, "HTTP 500"},
		{"bad gateway html", 502, `<html>Bad Gateway</html>`, VerifyResult{}, "HTTP 502"},
		{"redirect", 302, ``, VerifyResult{}, "HTTP 302"},
		{"not json", 200, `<html>ok</html>`, VerifyResult{}, "unexpected body"},
		{"empty", 200, ``, VerifyResult{}, "unexpected body"},
		{"null", 200, `null`, VerifyResult{}, "unexpected body"},
		{"array", 200, `[{"isValid":true}]`, VerifyResult{}, "unexpected body"},
		{"string", 200, `"isValid"`, VerifyResult{}, "unexpected body"},
		{"object without isValid", 200, `{"error":"maintenance"}`, VerifyResult{}, "unexpected body"},
		{"isValid of the wrong type", 200, `{"isValid":"true"}`, VerifyResult{}, "unexpected body"},
		{"isValid null", 200, `{"isValid":null}`, VerifyResult{}, "unexpected body"},
		{"trailing data", 200, `{"isValid":true}{"isValid":false}`, VerifyResult{}, "unexpected body"},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			_, f := newFake(t, tt.status, tt.body)
			got, err := f.Verify(context.Background(), testPayload(), testRequirements())
			checkCall(t, got, tt.want, err, tt.wantErr)
		})
	}
}

func TestSettle(t *testing.T) {
	const txID = "0.0.7162784@1796332297.848847021"
	refusal := SettleResult{ErrorReason: "transaction_failed", ErrorMessage: "INSUFFICIENT_PAYER_BALANCE", Payer: "0.0.11719024", Network: "hedera:testnet"}
	const refusalBody = `{"success":false,"errorReason":"transaction_failed","errorMessage":"INSUFFICIENT_PAYER_BALANCE","payer":"0.0.11719024","transaction":"","network":"hedera:testnet"}`
	tests := []struct {
		name    string
		status  int
		body    string
		want    SettleResult
		wantErr string
	}{
		{"settled", 200, `{"success":true,"payer":"0.0.11719024","transaction":"` + txID + `","network":"hedera:testnet"}`,
			SettleResult{Success: true, Payer: "0.0.11719024", Transaction: txID, Network: "hedera:testnet"}, ""},
		{"settled, 201", 201, `{"success":true,"transaction":"` + txID + `","network":"hedera:testnet"}`,
			SettleResult{Success: true, Transaction: txID, Network: "hedera:testnet"}, ""},
		{"refused", 200, refusalBody, refusal, ""},
		{"refused on a 4xx", 402, refusalBody, refusal, ""},
		{"refused on a 5xx", 500, refusalBody, SettleResult{}, "HTTP 500"},
		{"4xx claiming success", 400, `{"success":true,"errorReason":"x","transaction":"` + txID + `"}`, SettleResult{}, "HTTP 400"},
		{"4xx without a reason", 400, `{"success":false}`, SettleResult{}, "HTTP 400"},
		{"success without a transaction", 200, `{"success":true,"network":"hedera:testnet"}`, SettleResult{}, "success without a transaction ID"},
		{"success with an empty transaction", 200, `{"success":true,"transaction":"","network":"hedera:testnet"}`, SettleResult{}, "success without a transaction ID"},
		{"service unavailable", 503, `upstream connect error`, SettleResult{}, `HTTP 503: "upstream connect error"`},
		{"not json", 200, `OK`, SettleResult{}, "unexpected body"},
		{"null", 200, `null`, SettleResult{}, "unexpected body"},
		{"array", 200, `[]`, SettleResult{}, "unexpected body"},
		{"object without success", 200, `{"transaction":"` + txID + `"}`, SettleResult{}, "unexpected body"},
		{"a verify answer", 200, `{"isValid":true}`, SettleResult{}, "unexpected body"},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			_, f := newFake(t, tt.status, tt.body)
			got, err := f.Settle(context.Background(), testPayload(), testRequirements())
			checkCall(t, got, tt.want, err, tt.wantErr)
		})
	}
}

func checkCall[T comparable](t *testing.T, got, want T, err error, wantErr string) {
	t.Helper()
	assertNoPayment(t, err)
	if wantErr == "" {
		if err != nil {
			t.Fatal(err)
		}
		if got != want {
			t.Errorf("result = %+v, want %+v", got, want)
		}
		return
	}
	if err == nil || !strings.Contains(err.Error(), wantErr) {
		t.Fatalf("err = %v, want it to mention %q", err, wantErr)
	}
	var zero T
	if got != zero {
		t.Errorf("result with an error = %+v, want zero", got)
	}
}

func TestErrorsNeverCarryThePayment(t *testing.T) {
	echo := `{"error":"bad request","received":{"paymentPayload":{"payload":{"transaction":"` + testTx + `"}}}}`
	bodies := map[string]string{
		"echo":           echo,
		"echo, escaped":  strings.ReplaceAll(echo, "/", `\/`),
		"echo, far in":   strings.Repeat(" ", 4096) + echo,
		"long plaintext": strings.Repeat("x", 4096),
	}
	for name, body := range bodies {
		for _, status := range []int{200, 400, 500} {
			_, f := newFake(t, status, body)
			_, verr := f.Verify(context.Background(), testPayload(), testRequirements())
			_, serr := f.Settle(context.Background(), testPayload(), testRequirements())
			for _, err := range []error{verr, serr} {
				if err == nil {
					t.Fatalf("%s, HTTP %d: no error", name, status)
				}
				assertNoPayment(t, err)
				if len(err.Error()) > 4*maxExcerptBytes+200 {
					t.Errorf("%s, HTTP %d: error of %d bytes is not bounded", name, status, len(err.Error()))
				}
			}
		}
	}
}

func TestOversizedAnswer(t *testing.T) {
	// Valid JSON padded past the cap must not be read as a truncated success.
	pad := strings.Repeat(" ", maxResponseBytes)
	_, f := newFake(t, http.StatusOK, `{"isValid":true,"success":true,"transaction":"0.0.1@1.2","kinds":[]}`+pad)

	if got, err := f.Verify(context.Background(), testPayload(), testRequirements()); err == nil || !strings.Contains(err.Error(), "larger than") {
		t.Errorf("Verify = %+v, %v", got, err)
	}
	if got, err := f.Settle(context.Background(), testPayload(), testRequirements()); err == nil || !strings.Contains(err.Error(), "larger than") {
		t.Errorf("Settle = %+v, %v", got, err)
	}
	if got, err := f.FeePayer(context.Background(), "hedera:testnet"); err == nil || !strings.Contains(err.Error(), "larger than") {
		t.Errorf("FeePayer = %q, %v", got, err)
	}

	_, f = newFake(t, http.StatusOK, `{"isValid":true}`+pad[:maxResponseBytes-len(`{"isValid":true}`)])
	if got, err := f.Verify(context.Background(), testPayload(), testRequirements()); err != nil || !got.IsValid {
		t.Errorf("answer of exactly the cap: %+v, %v", got, err)
	}
}

func TestContextErrors(t *testing.T) {
	release := make(chan struct{})
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		io.Copy(io.Discard, r.Body)
		select {
		case <-r.Context().Done():
		case <-release:
		}
	}))
	t.Cleanup(srv.Close)
	t.Cleanup(func() { close(release) })
	f := NewFacilitator(srv.URL, srv.Client())

	calls := map[string]func(context.Context) error{
		"FeePayer": func(ctx context.Context) error { _, err := f.FeePayer(ctx, "hedera:testnet"); return err },
		"Verify": func(ctx context.Context) error {
			_, err := f.Verify(ctx, testPayload(), testRequirements())
			return err
		},
		"Settle": func(ctx context.Context) error {
			_, err := f.Settle(ctx, testPayload(), testRequirements())
			return err
		},
	}
	for name, call := range calls {
		t.Run(name+"/deadline", func(t *testing.T) {
			ctx, cancel := context.WithTimeout(context.Background(), 50*time.Millisecond)
			defer cancel()
			err := call(ctx)
			if !errors.Is(err, context.DeadlineExceeded) {
				t.Errorf("err = %v, want context.DeadlineExceeded", err)
			}
			assertNoPayment(t, err)
		})
		t.Run(name+"/canceled", func(t *testing.T) {
			ctx, cancel := context.WithCancel(context.Background())
			time.AfterFunc(50*time.Millisecond, cancel)
			err := call(ctx)
			if !errors.Is(err, context.Canceled) {
				t.Errorf("err = %v, want context.Canceled", err)
			}
			assertNoPayment(t, err)
		})
	}
}

func TestDeadlineWhileReadingTheBody(t *testing.T) {
	release := make(chan struct{})
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		io.Copy(io.Discard, r.Body)
		io.WriteString(w, `{"isValid":`)
		w.(http.Flusher).Flush()
		select {
		case <-r.Context().Done():
		case <-release:
		}
	}))
	t.Cleanup(srv.Close)
	t.Cleanup(func() { close(release) })

	ctx, cancel := context.WithTimeout(context.Background(), 50*time.Millisecond)
	defer cancel()
	_, err := NewFacilitator(srv.URL, srv.Client()).Verify(ctx, testPayload(), testRequirements())
	if !errors.Is(err, context.DeadlineExceeded) {
		t.Errorf("err = %v, want context.DeadlineExceeded", err)
	}
}

func TestUnreachableFacilitator(t *testing.T) {
	srv := httptest.NewServer(http.NotFoundHandler())
	f := NewFacilitator(srv.URL, srv.Client())
	srv.Close()
	_, err := f.Settle(context.Background(), testPayload(), testRequirements())
	if err == nil || !strings.Contains(err.Error(), "facilitator /settle") {
		t.Fatalf("err = %v", err)
	}
	assertNoPayment(t, err)
}

func TestFeePayer(t *testing.T) {
	const blocky = `{"kinds":[` +
		`{"x402Version":1,"scheme":"exact","network":"hedera:testnet","extra":{"feePayer":"0.0.1"}},` +
		`{"x402Version":2,"scheme":"upto","network":"hedera:testnet","extra":{"feePayer":"0.0.2"}},` +
		`{"x402Version":2,"scheme":"exact","network":"hedera:mainnet","extra":{"feePayer":"0.0.3"}},` +
		`{"x402Version":2,"scheme":"exact","network":"eip155:84532"},` +
		`{"x402Version":2,"scheme":"exact","network":"hedera:testnet","extra":{"feePayer":"0.0.7162784","assetTransferMethods":["cryptoTransfer","transferExecutor"]}}` +
		`],"extensions":[],"signers":{}}`
	tests := []struct {
		name    string
		status  int
		body    string
		network string
		want    string
		wantErr string
	}{
		{"testnet", 200, blocky, "hedera:testnet", "0.0.7162784", ""},
		{"mainnet", 200, blocky, "hedera:mainnet", "0.0.3", ""},
		{"network not listed", 200, blocky, "hedera:previewnet", "", "is not listed"},
		{"no kinds", 200, `{"kinds":[]}`, "hedera:testnet", "", "is not listed"},
		{"empty object", 200, `{}`, "hedera:testnet", "", "is not listed"},
		{"kind without extra", 200, blocky, "eip155:84532", "", "no feePayer"},
		{"feePayer empty", 200, `{"kinds":[{"x402Version":2,"scheme":"exact","network":"hedera:testnet","extra":{"feePayer":""}}]}`, "hedera:testnet", "", "no feePayer"},
		{"feePayer not a string", 200, `{"kinds":[{"x402Version":2,"scheme":"exact","network":"hedera:testnet","extra":{"feePayer":7162784}}]}`, "hedera:testnet", "", "no feePayer"},
		{"not json", 200, `<html></html>`, "hedera:testnet", "", "not the expected JSON"},
		{"kinds of the wrong type", 200, `{"kinds":"none"}`, "hedera:testnet", "", "not the expected JSON"},
		{"server error", 500, blocky, "hedera:testnet", "", "HTTP 500"},
		{"not found", 404, `not found`, "hedera:testnet", "", `HTTP 404: "not found"`},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			fake, f := newFake(t, tt.status, tt.body)
			got, err := f.FeePayer(context.Background(), tt.network)
			checkCall(t, got, tt.want, err, tt.wantErr)
			req := fake.only(t)
			if req.method != http.MethodGet || req.path != "/supported" || req.body != "" {
				t.Errorf("request = %s %s with body %q", req.method, req.path, req.body)
			}
		})
	}
}
