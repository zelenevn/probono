package server

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/zelenevn/probono/backend/provider-gateway/internal/mirror"
	"github.com/zelenevn/probono/backend/provider-gateway/internal/pricing"
	"github.com/zelenevn/probono/backend/provider-gateway/internal/upstream"
	"github.com/zelenevn/probono/backend/provider-gateway/internal/x402"
)

const (
	testNow = 1764800000

	// gemma is listed and sold in two tiers, free is listed but has no price,
	// ghost has a price but the upstream does not list it.
	testPrices = `{"models":{
		"gemma":[{"max_output_tokens":100,"amount":"1000"},{"max_output_tokens":1000,"amount":"5000"}],
		"llama":[{"max_output_tokens":200,"amount":"700"}],
		"ghost":[{"max_output_tokens":100,"amount":"1"}]}}`

	smallAmount = "1000"
	largeAmount = "5000"
	smallBody   = `{"model":"gemma","max_tokens":50,"messages":[{"role":"user","content":"a very private question"}]}`
	largeBody   = `{"model":"gemma","max_tokens":500,"messages":[{"role":"user","content":"a very private question"}]}`
	noLimitBody = `{"model":"gemma","messages":[{"role":"user","content":"a very private question"}]}`
	bodySecret  = "a very private question"
	answerBody  = `{"id":"chatcmpl-1","choices":[{"message":{"role":"assistant","content":"the paid answer"}}]}`
)

var testConfig = Config{
	Network:           "hedera:testnet",
	Asset:             "0.0.429274",
	PayTo:             "0.0.5005",
	FeePayer:          "0.0.7162",
	PublicURL:         "https://gw.example",
	MaxTimeoutSeconds: 180,
	MaxBodyBytes:      4096,
	UpstreamTimeout:   time.Minute,
	ConfirmTimeout:    time.Minute,
	ModelsRefresh:     time.Minute,
}

type clock struct {
	mu sync.Mutex
	t  time.Time
}

func (c *clock) Now() time.Time {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.t
}

func (c *clock) Advance(d time.Duration) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.t = c.t.Add(d)
}

type facilitatorCall struct {
	payload x402.Payload
	req     x402.Requirements
	ctxErr  error
}

type fakeFacilitator struct {
	mu        sync.Mutex
	clock     *clock
	verifies  []facilitatorCall
	settles   []facilitatorCall
	verifyRes x402.VerifyResult
	verifyErr error
	// settle overrides the default answer: success with a fresh transaction ID.
	settle func() (x402.SettleResult, error)
}

func (f *fakeFacilitator) Verify(ctx context.Context, p x402.Payload, r x402.Requirements) (x402.VerifyResult, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.verifies = append(f.verifies, facilitatorCall{p, r, ctx.Err()})
	return f.verifyRes, f.verifyErr
}

func (f *fakeFacilitator) Settle(ctx context.Context, p x402.Payload, r x402.Requirements) (x402.SettleResult, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.settles = append(f.settles, facilitatorCall{p, r, ctx.Err()})
	if f.settle != nil {
		return f.settle()
	}
	return settled(fmt.Sprintf("0.0.1001@%d.%d", f.clock.Now().Unix(), len(f.settles))), nil
}

func (f *fakeFacilitator) counts() (verifies, settles int) {
	f.mu.Lock()
	defer f.mu.Unlock()
	return len(f.verifies), len(f.settles)
}

func settled(tx string) x402.SettleResult {
	return x402.SettleResult{Success: true, Payer: "0.0.1001", Transaction: tx, Network: "hedera:testnet"}
}

type fakeConfirmer struct {
	mu      sync.Mutex
	calls   []mirror.Expect
	ctxErrs []error
	err     error
}

func (m *fakeConfirmer) Confirm(ctx context.Context, want mirror.Expect) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.calls = append(m.calls, want)
	m.ctxErrs = append(m.ctxErrs, ctx.Err())
	return m.err
}

func (m *fakeConfirmer) count() int {
	m.mu.Lock()
	defer m.mu.Unlock()
	return len(m.calls)
}

type fakeUpstream struct {
	mu          sync.Mutex
	models      []upstream.Model
	modelsErr   error
	modelsCalls int
	chats       [][]byte
	result      upstream.Result
	err         error
	// hook runs inside ChatCompletions, outside the lock.
	hook func(ctx context.Context) error
}

func (u *fakeUpstream) Models(context.Context) ([]upstream.Model, error) {
	u.mu.Lock()
	defer u.mu.Unlock()
	u.modelsCalls++
	return u.models, u.modelsErr
}

func (u *fakeUpstream) ChatCompletions(ctx context.Context, body []byte) (upstream.Result, error) {
	u.mu.Lock()
	u.chats = append(u.chats, body)
	result, err, hook := u.result, u.err, u.hook
	u.mu.Unlock()
	if hook != nil {
		if hookErr := hook(ctx); hookErr != nil {
			return upstream.Result{}, hookErr
		}
	}
	return result, err
}

func (u *fakeUpstream) set(result upstream.Result, err error) {
	u.mu.Lock()
	defer u.mu.Unlock()
	u.result, u.err = result, err
}

func (u *fakeUpstream) count() int {
	u.mu.Lock()
	defer u.mu.Unlock()
	return len(u.chats)
}

type rig struct {
	t     *testing.T
	s     *Server
	h     http.Handler
	clock *clock
	f     *fakeFacilitator
	m     *fakeConfirmer
	u     *fakeUpstream
	logs  *bytes.Buffer
	txs   int
}

func newRig(t *testing.T, edit ...func(*Config)) *rig {
	t.Helper()
	path := filepath.Join(t.TempDir(), "prices.json")
	if err := os.WriteFile(path, []byte(testPrices), 0o600); err != nil {
		t.Fatal(err)
	}
	prices, err := pricing.Load(path)
	if err != nil {
		t.Fatal(err)
	}
	cfg := testConfig
	for _, fn := range edit {
		fn(&cfg)
	}
	c := &clock{t: time.Unix(testNow, 0)}
	r := &rig{
		t:     t,
		clock: c,
		f:     &fakeFacilitator{clock: c, verifyRes: x402.VerifyResult{IsValid: true, Payer: "0.0.1001"}},
		m:     &fakeConfirmer{},
		u: &fakeUpstream{
			models: []upstream.Model{
				{ID: "llama", Object: "model", Created: 7, OwnedBy: "me"},
				{ID: "free", Object: "model"},
				{ID: "gemma", Object: "model"},
			},
			result: upstream.Result{Status: 200, ContentType: "application/json; charset=utf-8", Body: []byte(answerBody)},
		},
		logs: &bytes.Buffer{},
	}
	r.s = New(cfg, prices, r.f, r.m, r.u, slog.New(slog.NewJSONHandler(r.logs, nil)))
	r.s.now = c.Now
	r.h = r.s.Handler()
	return r
}

func (r *rig) requirements(amount string) x402.Requirements {
	return x402.Requirements{
		Scheme:            "exact",
		Network:           testConfig.Network,
		Asset:             testConfig.Asset,
		Amount:            amount,
		PayTo:             testConfig.PayTo,
		MaxTimeoutSeconds: testConfig.MaxTimeoutSeconds,
		Extra:             map[string]any{"feePayer": testConfig.FeePayer},
	}
}

// payment builds a PAYMENT-SIGNATURE header that accepts req and carries tx as
// the transaction bytes.
func payment(t *testing.T, req x402.Requirements, tx string) string {
	t.Helper()
	inner, _ := json.Marshal(map[string]string{"transaction": base64.StdEncoding.EncodeToString([]byte(tx))})
	header, err := x402.EncodeHeader(x402.Payload{X402Version: 2, Accepted: req, Payload: inner})
	if err != nil {
		t.Fatal(err)
	}
	return header
}

// pay returns a new payment of amount on every call.
func (r *rig) pay(amount string) string {
	r.txs++
	return payment(r.t, r.requirements(amount), fmt.Sprintf("signed transaction %d", r.txs))
}

func (r *rig) post(body string, payments ...string) *httptest.ResponseRecorder {
	r.t.Helper()
	return r.postCtx(context.Background(), body, payments...)
}

func (r *rig) postCtx(ctx context.Context, body string, payments ...string) *httptest.ResponseRecorder {
	r.t.Helper()
	req := httptest.NewRequest(http.MethodPost, "/v1/chat/completions", strings.NewReader(body)).WithContext(ctx)
	for _, p := range payments {
		req.Header.Add(x402.HeaderSignature, p)
	}
	rec := httptest.NewRecorder()
	r.h.ServeHTTP(rec, req)
	return rec
}

func (r *rig) get(path string) *httptest.ResponseRecorder {
	rec := httptest.NewRecorder()
	r.h.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, path, nil))
	return rec
}

// wantCalls checks how often each fake was called so far.
func (r *rig) wantCalls(verifies, chats, settles, confirms int) {
	r.t.Helper()
	gotVerifies, gotSettles := r.f.counts()
	got := [4]int{gotVerifies, r.u.count(), gotSettles, r.m.count()}
	if want := [4]int{verifies, chats, settles, confirms}; got != want {
		r.t.Errorf("calls (verify, upstream, settle, confirm) = %v, want %v", got, want)
	}
}

func errorCode(t *testing.T, rec *httptest.ResponseRecorder) string {
	t.Helper()
	var body errorBody
	if err := json.Unmarshal(rec.Body.Bytes(), &body); err != nil {
		t.Fatalf("error body %q: %v", rec.Body, err)
	}
	if body.Error.Message == "" || body.Error.Type == "" {
		t.Errorf("error body %q lacks a message or a type", rec.Body)
	}
	return body.Error.Code
}

func wantError(t *testing.T, rec *httptest.ResponseRecorder, status int, code string) {
	t.Helper()
	if rec.Code != status {
		t.Fatalf("status = %d, want %d, body = %s", rec.Code, status, rec.Body)
	}
	if got := errorCode(t, rec); got != code {
		t.Errorf("code = %q, want %q", got, code)
	}
	if strings.Contains(rec.Body.String(), "the paid answer") {
		t.Errorf("the answer leaked into an error: %s", rec.Body)
	}
}

// wantRequired checks the whole shape of a 402 and returns its Required.
func wantRequired(t *testing.T, rec *httptest.ResponseRecorder, amount, reason string) x402.Required {
	t.Helper()
	if rec.Code != http.StatusPaymentRequired {
		t.Fatalf("status = %d, want 402, body = %s", rec.Code, rec.Body)
	}
	if got := rec.Header().Get("Cache-Control"); got != "no-store" {
		t.Errorf("Cache-Control = %q", got)
	}
	if got := rec.Header().Get("Content-Type"); got != "application/json" {
		t.Errorf("Content-Type = %q", got)
	}
	var fromBody, fromHeader x402.Required
	if err := json.Unmarshal(rec.Body.Bytes(), &fromBody); err != nil {
		t.Fatalf("402 body %q: %v", rec.Body, err)
	}
	raw, err := base64.StdEncoding.DecodeString(rec.Header().Get(x402.HeaderRequired))
	if err != nil {
		t.Fatalf("PAYMENT-REQUIRED: %v", err)
	}
	if err := json.Unmarshal(raw, &fromHeader); err != nil {
		t.Fatalf("PAYMENT-REQUIRED %q: %v", raw, err)
	}
	if !reflect.DeepEqual(fromBody, fromHeader) {
		t.Errorf("body %+v differs from header %+v", fromBody, fromHeader)
	}
	want := x402.Required{
		X402Version: 2,
		Error:       reason,
		Resource:    x402.Resource{URL: "https://gw.example/v1/chat/completions", Description: resourceDescription, MimeType: "application/json"},
		Accepts: []x402.Requirements{{
			Scheme: "exact", Network: "hedera:testnet", Asset: "0.0.429274", Amount: amount, PayTo: "0.0.5005",
			MaxTimeoutSeconds: 180, Extra: map[string]any{"feePayer": "0.0.7162"},
		}},
	}
	if !reflect.DeepEqual(fromBody, want) {
		t.Errorf("required = %+v, want %+v", fromBody, want)
	}
	if strings.Contains(rec.Body.String(), "the paid answer") {
		t.Errorf("the answer leaked into a 402: %s", rec.Body)
	}
	return fromBody
}

func TestHealthz(t *testing.T) {
	s := New(Config{}, pricing.Table{}, nil, nil, nil, slog.New(slog.DiscardHandler))
	rec := httptest.NewRecorder()
	s.Handler().ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/healthz", nil))
	body, _ := io.ReadAll(rec.Body)
	if rec.Code != http.StatusOK || string(body) != "ok\n" {
		t.Errorf("GET /healthz = %d %q", rec.Code, body)
	}
}

func TestUnknownPathAndMethod(t *testing.T) {
	r := newRig(t)
	for _, path := range []string{"/", "/v1", "/v1/completions", "/v1/chat/completions/x", "/v1/models/gemma"} {
		wantError(t, r.get(path), http.StatusNotFound, codeNotFound)
	}
	rec := r.get("/v1/chat/completions")
	wantError(t, rec, http.StatusMethodNotAllowed, codeMethodNotAllowed)
	if rec.Header().Get("Allow") != "POST" {
		t.Errorf("Allow = %q", rec.Header().Get("Allow"))
	}
	r.wantCalls(0, 0, 0, 0)
}

func TestNoPayment(t *testing.T) {
	tests := []struct {
		name, body, amount string
	}{
		{"small tier", smallBody, smallAmount},
		{"large tier", largeBody, largeAmount},
		{"no limit is the top tier", noLimitBody, largeAmount},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			r := newRig(t)
			wantRequired(t, r.post(tt.body), tt.amount, reasonPaymentRequired)
			r.wantCalls(0, 0, 0, 0)
		})
	}

	t.Run("v1 header is ignored", func(t *testing.T) {
		r := newRig(t)
		req := httptest.NewRequest(http.MethodPost, "/v1/chat/completions", strings.NewReader(smallBody))
		req.Header.Set("X-PAYMENT", r.pay(smallAmount))
		rec := httptest.NewRecorder()
		r.h.ServeHTTP(rec, req)
		wantRequired(t, rec, smallAmount, reasonPaymentRequired)
		r.wantCalls(0, 0, 0, 0)
	})
}

// An invalid request is refused before the payment is looked at.
func TestInvalidRequests(t *testing.T) {
	tests := []struct {
		name   string
		body   string
		status int
		code   string
	}{
		{"body too large", `{"model":"gemma","max_tokens":50,"x":"` + strings.Repeat("a", 5000) + `"}`, 413, codeBodyTooLarge},
		{"not json", `hello`, 400, codeInvalidRequest},
		{"no model", `{"max_tokens":50}`, 400, codeInvalidRequest},
		{"duplicate limit", `{"model":"gemma","max_tokens":50,"max_tokens":500}`, 400, codeInvalidRequest},
		{"n above 1", `{"model":"gemma","max_tokens":50,"n":2}`, 400, codeInvalidRequest},
		{"limit above the top tier", `{"model":"gemma","max_tokens":1001}`, 400, codeInvalidRequest},
		{"model neither listed nor sold", `{"model":"nope","max_tokens":50}`, 404, codeModelNotFound},
		{"model listed but not sold", `{"model":"free","max_tokens":50}`, 404, codeModelNotFound},
		{"model sold but not listed", `{"model":"ghost","max_tokens":50}`, 404, codeModelNotFound},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			r := newRig(t)
			for _, payments := range [][]string{nil, {r.pay(smallAmount)}} {
				wantError(t, r.post(tt.body, payments...), tt.status, tt.code)
			}
			r.wantCalls(0, 0, 0, 0)
		})
	}

	t.Run("unknown models are indistinguishable", func(t *testing.T) {
		r := newRig(t)
		unlisted := r.post(`{"model":"ghost","max_tokens":50}`)
		unpriced := r.post(`{"model":"free","max_tokens":50}`)
		if unlisted.Body.String() != unpriced.Body.String() {
			t.Errorf("unlisted %s, unpriced %s", unlisted.Body, unpriced.Body)
		}
	})
}

func TestBadPayment(t *testing.T) {
	changed := func(edit func(*x402.Requirements)) func(*rig) []string {
		return func(r *rig) []string {
			req := r.requirements(smallAmount)
			edit(&req)
			return []string{payment(r.t, req, "tx")}
		}
	}
	tests := []struct {
		name     string
		body     string
		amount   string
		payments func(*rig) []string
		reason   string
	}{
		{"not base64", smallBody, smallAmount, func(*rig) []string { return []string{"!!!"} }, reasonInvalidPayment},
		{"not a payload", smallBody, smallAmount, func(*rig) []string { return []string{base64.StdEncoding.EncodeToString([]byte(`[]`))} }, reasonInvalidPayment},
		{"version 1", smallBody, smallAmount, func(r *rig) []string {
			h, _ := x402.EncodeHeader(x402.Payload{X402Version: 1, Accepted: r.requirements(smallAmount), Payload: json.RawMessage(`{"transaction":"dHg="}`)})
			return []string{h}
		}, reasonInvalidPayment},
		{"no transaction", smallBody, smallAmount, func(r *rig) []string {
			h, _ := x402.EncodeHeader(x402.Payload{X402Version: 2, Accepted: r.requirements(smallAmount), Payload: json.RawMessage(`{}`)})
			return []string{h}
		}, reasonInvalidPayment},
		{"header sent twice", smallBody, smallAmount, func(r *rig) []string { return []string{r.pay(smallAmount), r.pay(smallAmount)} }, reasonInvalidPayment},
		{"small tier paid, large body", largeBody, largeAmount, func(r *rig) []string { return []string{r.pay(smallAmount)} }, reasonMismatch},
		{"small tier paid, no limit", noLimitBody, largeAmount, func(r *rig) []string { return []string{r.pay(smallAmount)} }, reasonMismatch},
		{"scheme", smallBody, smallAmount, changed(func(q *x402.Requirements) { q.Scheme = "upto" }), reasonMismatch},
		{"network", smallBody, smallAmount, changed(func(q *x402.Requirements) { q.Network = "hedera:mainnet" }), reasonMismatch},
		{"asset", smallBody, smallAmount, changed(func(q *x402.Requirements) { q.Asset = "0.0.1" }), reasonMismatch},
		{"amount", smallBody, smallAmount, changed(func(q *x402.Requirements) { q.Amount = "999" }), reasonMismatch},
		{"payTo", smallBody, smallAmount, changed(func(q *x402.Requirements) { q.PayTo = "0.0.6666" }), reasonMismatch},
		{"maxTimeoutSeconds", smallBody, smallAmount, changed(func(q *x402.Requirements) { q.MaxTimeoutSeconds = 3600 }), reasonMismatch},
		{"feePayer", smallBody, smallAmount, changed(func(q *x402.Requirements) { q.Extra = map[string]any{"feePayer": "0.0.6666"} }), reasonMismatch},
		{"no extra", smallBody, smallAmount, changed(func(q *x402.Requirements) { q.Extra = nil }), reasonMismatch},
		{"more extra", smallBody, smallAmount, changed(func(q *x402.Requirements) { q.Extra["memo"] = "x" }), reasonMismatch},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			r := newRig(t)
			wantRequired(t, r.post(tt.body, tt.payments(r)...), tt.amount, tt.reason)
			r.wantCalls(0, 0, 0, 0)
		})
	}
}

func TestPaidRequest(t *testing.T) {
	r := newRig(t)
	header := r.pay(smallAmount)
	rec := r.post(smallBody, header)
	if rec.Code != http.StatusOK {
		t.Fatalf("status = %d, body = %s", rec.Code, rec.Body)
	}
	if rec.Body.String() != answerBody {
		t.Errorf("body = %s", rec.Body)
	}
	if got := rec.Header().Get("Content-Type"); got != "application/json; charset=utf-8" {
		t.Errorf("Content-Type = %q", got)
	}
	if got := rec.Header().Get("Cache-Control"); got != "private" {
		t.Errorf("Cache-Control = %q", got)
	}
	r.wantCalls(1, 1, 1, 1)

	wantTx := fmt.Sprintf("0.0.1001@%d.1", testNow)
	raw, err := base64.StdEncoding.DecodeString(rec.Header().Get(x402.HeaderResponse))
	if err != nil {
		t.Fatalf("PAYMENT-RESPONSE: %v", err)
	}
	var response x402.SettleResult
	if err := json.Unmarshal(raw, &response); err != nil || response != settled(wantTx) {
		t.Errorf("PAYMENT-RESPONSE = %s (%v)", raw, err)
	}

	wantPayload, err := x402.DecodePayload(header)
	if err != nil {
		t.Fatal(err)
	}
	for name, call := range map[string]facilitatorCall{"verify": r.f.verifies[0], "settle": r.f.settles[0]} {
		if !reflect.DeepEqual(call.req, r.requirements(smallAmount)) {
			t.Errorf("%s requirements = %+v", name, call.req)
		}
		if !reflect.DeepEqual(call.payload, wantPayload) {
			t.Errorf("%s payload = %+v", name, call.payload)
		}
	}
	wantExpect := mirror.Expect{
		TransactionID: wantTx, PayTo: "0.0.5005", Asset: "0.0.429274", Amount: smallAmount,
		// The payment must reach consensus after the settle was asked for,
		// less the allowance for this host's clock.
		NotBefore: time.Unix(testNow, 0).Add(-consensusSkew),
	}
	if r.m.calls[0] != wantExpect {
		t.Errorf("confirm = %+v, want %+v", r.m.calls[0], wantExpect)
	}
	if string(r.u.chats[0]) != smallBody {
		t.Errorf("forwarded body = %s", r.u.chats[0])
	}
}

// A request without a limit is priced at the top tier and forwarded with that
// tier's limit.
func TestForwardedBodyGetsTheLimit(t *testing.T) {
	r := newRig(t)
	rec := r.post(noLimitBody, r.pay(largeAmount))
	if rec.Code != http.StatusOK {
		t.Fatalf("status = %d, body = %s", rec.Code, rec.Body)
	}
	want := `{"max_tokens":1000,` + noLimitBody[1:]
	if string(r.u.chats[0]) != want {
		t.Errorf("forwarded body = %s, want %s", r.u.chats[0], want)
	}
	if r.f.settles[0].req.Amount != largeAmount || r.m.calls[0].Amount != largeAmount {
		t.Errorf("settled %s, confirmed %s, want %s", r.f.settles[0].req.Amount, r.m.calls[0].Amount, largeAmount)
	}
}

func TestEmptyAnswerIsStillPaid(t *testing.T) {
	r := newRig(t)
	r.u.set(upstream.Result{Status: 200}, nil)
	rec := r.post(smallBody, r.pay(smallAmount))
	if rec.Code != http.StatusOK || rec.Body.Len() != 0 || rec.Header().Get("Content-Type") != "application/json" {
		t.Errorf("status = %d, content type = %q, body = %q", rec.Code, rec.Header().Get("Content-Type"), rec.Body)
	}
	r.wantCalls(1, 1, 1, 1)
}

func TestStreamPassedThrough(t *testing.T) {
	r := newRig(t)
	sse := "data: {\"choices\":[{\"delta\":{\"content\":\"hi\"}}]}\n\ndata: [DONE]\n\n"
	r.u.set(upstream.Result{Status: 200, ContentType: "text/event-stream", Body: []byte(sse)}, nil)
	body := `{"model":"gemma","max_tokens":50,"stream":true,"messages":[]}`
	rec := r.post(body, r.pay(smallAmount))
	if rec.Code != http.StatusOK || rec.Body.String() != sse || rec.Header().Get("Content-Type") != "text/event-stream" {
		t.Errorf("status = %d, content type = %q, body = %q", rec.Code, rec.Header().Get("Content-Type"), rec.Body)
	}
	if rec.Header().Get(x402.HeaderResponse) == "" {
		t.Error("no PAYMENT-RESPONSE")
	}
	r.wantCalls(1, 1, 1, 1)
}

func TestVerify(t *testing.T) {
	t.Run("invalid", func(t *testing.T) {
		r := newRig(t)
		r.f.verifyRes = x402.VerifyResult{IsValid: false, InvalidReason: "facilitator says no", InvalidMessage: "facilitator detail"}
		header := r.pay(smallAmount)
		rec := r.post(smallBody, header)
		wantRequired(t, rec, smallAmount, reasonVerifyRejected)
		if strings.Contains(rec.Body.String(), "facilitator") {
			t.Errorf("facilitator text in the body: %s", rec.Body)
		}
		r.wantCalls(1, 0, 0, 0)

		// The claim was released: the same payment is verified again.
		r.f.verifyRes = x402.VerifyResult{IsValid: true}
		if rec := r.post(smallBody, header); rec.Code != http.StatusOK {
			t.Errorf("retry: status = %d, body = %s", rec.Code, rec.Body)
		}
	})

	t.Run("facilitator failed", func(t *testing.T) {
		r := newRig(t)
		r.f.verifyErr = errors.New("facilitator /verify: HTTP 500: boom")
		header := r.pay(smallAmount)
		rec := r.post(smallBody, header)
		wantError(t, rec, http.StatusBadGateway, codeFacilitatorUnavailable)
		if strings.Contains(rec.Body.String(), "boom") {
			t.Errorf("facilitator text in the body: %s", rec.Body)
		}
		r.wantCalls(1, 0, 0, 0)

		r.f.verifyErr = nil
		if rec := r.post(smallBody, header); rec.Code != http.StatusOK {
			t.Errorf("retry: status = %d, body = %s", rec.Code, rec.Body)
		}
	})
}

func TestUpstreamFailures(t *testing.T) {
	keyEcho := `{"error":{"message":"Incorrect API key provided: sk-upstream-key"}}`
	tests := []struct {
		name        string
		result      upstream.Result
		err         error
		status      int
		code        string // empty: the upstream's answer is passed through
		contentType string
	}{
		{"transport error", upstream.Result{}, errors.New("upstream: chat completions: dial tcp: refused"), 502, codeUpstreamUnavailable, ""},
		{"deadline", upstream.Result{}, fmt.Errorf("upstream: chat completions: %w", context.DeadlineExceeded), 504, codeUpstreamTimeout, ""},
		{"401", upstream.Result{Status: 401, ContentType: "application/json", Body: []byte(keyEcho)}, nil, 502, codeUpstreamUnavailable, ""},
		{"403", upstream.Result{Status: 403, ContentType: "application/json", Body: []byte(keyEcho)}, nil, 502, codeUpstreamUnavailable, ""},
		{"redirect", upstream.Result{Status: 302, Body: []byte("moved")}, nil, 502, codeUpstreamUnavailable, ""},
		{"informational", upstream.Result{Status: 101}, nil, 502, codeUpstreamUnavailable, ""},
		{"status below 100", upstream.Result{Status: 99}, nil, 502, codeUpstreamUnavailable, ""},
		{"400", upstream.Result{Status: 400, ContentType: "application/json", Body: []byte(`{"error":{"message":"bad messages"}}`)}, nil, 400, "", "application/json"},
		{"429", upstream.Result{Status: 429, ContentType: "text/plain", Body: []byte("slow down")}, nil, 429, "", "text/plain"},
		{"500 without content type", upstream.Result{Status: 500, Body: []byte(`{"error":"oom"}`)}, nil, 500, "", "application/json"},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			r := newRig(t)
			r.u.set(tt.result, tt.err)
			header := r.pay(smallAmount)
			rec := r.post(smallBody, header)
			if tt.code != "" {
				wantError(t, rec, tt.status, tt.code)
				if strings.Contains(rec.Body.String(), "sk-upstream-key") || strings.Contains(rec.Body.String(), "refused") {
					t.Errorf("upstream text in the body: %s", rec.Body)
				}
			} else if rec.Code != tt.status || rec.Body.String() != string(tt.result.Body) || rec.Header().Get("Content-Type") != tt.contentType {
				t.Errorf("status = %d, content type = %q, body = %s", rec.Code, rec.Header().Get("Content-Type"), rec.Body)
			}
			if rec.Header().Get(x402.HeaderResponse) != "" {
				t.Error("PAYMENT-RESPONSE on an unpaid answer")
			}
			r.wantCalls(1, 1, 0, 0)

			// Nothing was settled, so the same payment works once the upstream does.
			r.u.set(upstream.Result{Status: 200, Body: []byte(answerBody)}, nil)
			if rec := r.post(smallBody, header); rec.Code != http.StatusOK {
				t.Errorf("retry: status = %d, body = %s", rec.Code, rec.Body)
			}
			r.wantCalls(2, 2, 1, 1)
		})
	}
}

func TestUpstreamTimeout(t *testing.T) {
	r := newRig(t, func(c *Config) { c.UpstreamTimeout = 20 * time.Millisecond })
	r.u.hook = func(ctx context.Context) error {
		<-ctx.Done()
		return ctx.Err()
	}
	wantError(t, r.post(smallBody, r.pay(smallAmount)), http.StatusGatewayTimeout, codeUpstreamTimeout)
	r.wantCalls(1, 1, 0, 0)
}

func TestClientGoneBeforeTheAnswer(t *testing.T) {
	r := newRig(t)
	ctx, cancel := context.WithCancel(context.Background())
	r.u.hook = func(ctx context.Context) error {
		cancel()
		<-ctx.Done()
		return ctx.Err()
	}
	header := r.pay(smallAmount)
	r.postCtx(ctx, smallBody, header)
	r.wantCalls(1, 1, 0, 0)

	r.u.hook = nil
	if rec := r.post(smallBody, header); rec.Code != http.StatusOK {
		t.Errorf("retry: status = %d, body = %s", rec.Code, rec.Body)
	}
}

// A caller that hangs up once the model has answered is still charged.
func TestClientGoneAfterTheAnswerStillSettles(t *testing.T) {
	r := newRig(t)
	ctx, cancel := context.WithCancel(context.Background())
	r.u.hook = func(context.Context) error {
		cancel()
		return nil
	}
	r.postCtx(ctx, smallBody, r.pay(smallAmount))
	r.wantCalls(1, 1, 1, 1)
	if err := r.f.settles[0].ctxErr; err != nil {
		t.Errorf("settle ran on a cancelled context: %v", err)
	}
	if err := r.m.ctxErrs[0]; err != nil {
		t.Errorf("confirm ran on a cancelled context: %v", err)
	}
}

func TestSettle(t *testing.T) {
	t.Run("refused", func(t *testing.T) {
		r := newRig(t)
		r.f.settle = func() (x402.SettleResult, error) {
			return x402.SettleResult{Success: false, ErrorReason: "facilitator says no", ErrorMessage: "facilitator detail"}, nil
		}
		header := r.pay(smallAmount)
		rec := r.post(smallBody, header)
		wantRequired(t, rec, smallAmount, reasonSettleRejected)
		if strings.Contains(rec.Body.String(), "facilitator") || rec.Header().Get(x402.HeaderResponse) != "" {
			t.Errorf("facilitator text or PAYMENT-RESPONSE on a refusal: %s", rec.Body)
		}
		r.wantCalls(1, 1, 1, 0)

		// Settle was attempted, so the payment stays refused.
		wantError(t, r.post(smallBody, header), http.StatusConflict, codePaymentReplayed)
		r.wantCalls(1, 1, 1, 0)
	})

	t.Run("facilitator failed", func(t *testing.T) {
		r := newRig(t)
		r.f.settle = func() (x402.SettleResult, error) {
			return x402.SettleResult{}, errors.New("facilitator /settle: HTTP 500: boom")
		}
		header := r.pay(smallAmount)
		rec := r.post(smallBody, header)
		wantError(t, rec, http.StatusBadGateway, codeSettlementFailed)
		if strings.Contains(rec.Body.String(), "boom") {
			t.Errorf("facilitator text in the body: %s", rec.Body)
		}
		r.wantCalls(1, 1, 1, 0)

		wantError(t, r.post(smallBody, header), http.StatusConflict, codePaymentReplayed)
		r.wantCalls(1, 1, 1, 0)
	})
}

func TestConfirmError(t *testing.T) {
	r := newRig(t)
	r.m.err = fmt.Errorf("%w: mirror detail", mirror.ErrNotConfirmed)
	header := r.pay(smallAmount)
	rec := r.post(smallBody, header)
	wantError(t, rec, http.StatusBadGateway, codePaymentUnconfirmed)
	if strings.Contains(rec.Body.String(), "mirror detail") {
		t.Errorf("mirror text in the body: %s", rec.Body)
	}
	raw, _ := base64.StdEncoding.DecodeString(rec.Header().Get(x402.HeaderResponse))
	if want := fmt.Sprintf(`"transaction":"0.0.1001@%d.1"`, testNow); !strings.Contains(string(raw), want) {
		t.Errorf("PAYMENT-RESPONSE = %s, want it to contain %s", raw, want)
	}
	r.wantCalls(1, 1, 1, 1)

	wantError(t, r.post(smallBody, header), http.StatusConflict, codePaymentReplayed)
	r.wantCalls(1, 1, 1, 1)
}

func TestReplaySequentialAndExpiry(t *testing.T) {
	r := newRig(t)
	header := r.pay(smallAmount)
	if rec := r.post(smallBody, header); rec.Code != http.StatusOK {
		t.Fatalf("status = %d, body = %s", rec.Code, rec.Body)
	}
	// Another request under the same payment is refused.
	const otherBody = smallBody + "\n"
	wantError(t, r.post(otherBody, header), http.StatusConflict, codePaymentReplayed)
	r.wantCalls(1, 1, 1, 1)

	// The unpadded spelling of the same transaction is the same payment.
	inner, _ := json.Marshal(map[string]string{"transaction": base64.RawStdEncoding.EncodeToString([]byte("signed transaction 1"))})
	respelled, _ := x402.EncodeHeader(x402.Payload{X402Version: 2, Accepted: r.requirements(smallAmount), Payload: inner})
	if respelled == header {
		t.Fatal("the respelled header equals the original")
	}
	wantError(t, r.post(otherBody, respelled), http.StatusConflict, codePaymentReplayed)

	r.clock.Advance(4*time.Minute + 59*time.Second)
	wantError(t, r.post(otherBody, header), http.StatusConflict, codePaymentReplayed)
	r.wantCalls(1, 1, 1, 1)

	// After expiry the claim is free again; the fake settles a new transaction.
	r.clock.Advance(time.Second)
	if rec := r.post(smallBody, header); rec.Code != http.StatusOK {
		t.Errorf("after expiry: status = %d, body = %s", rec.Code, rec.Body)
	}
	r.wantCalls(2, 2, 2, 2)
}

// The same payment with the same request gets the stored answer and its
// receipt header again, without a second charge, model call or receipt.
func TestServedAgain(t *testing.T) {
	r := newRig(t, func(c *Config) { c.MaxInFlight = 1 })
	header := r.pay(smallAmount)
	first := r.post(smallBody, header)
	if first.Code != http.StatusOK {
		t.Fatalf("status = %d, body = %s", first.Code, first.Body)
	}
	// A changed upstream answer shows that the model is not asked again.
	r.u.set(upstream.Result{Status: 200, Body: []byte(`{"id":"chatcmpl-2"}`)}, nil)
	// A full gateway still answers: nothing is in progress for this request.
	r.s.slots <- struct{}{}

	inner, _ := json.Marshal(map[string]string{"transaction": base64.RawStdEncoding.EncodeToString([]byte("signed transaction 1"))})
	respelled, _ := x402.EncodeHeader(x402.Payload{X402Version: 2, Accepted: r.requirements(smallAmount), Payload: inner})
	r.clock.Advance(claimRetention - time.Second)
	for _, again := range []string{header, respelled} {
		rec := r.post(smallBody, again)
		if rec.Code != http.StatusOK || rec.Body.String() != first.Body.String() {
			t.Errorf("status = %d, body = %s, want the first answer", rec.Code, rec.Body)
		}
		if got := rec.Header().Get(x402.HeaderResponse); got == "" || got != first.Header().Get(x402.HeaderResponse) {
			t.Errorf("PAYMENT-RESPONSE = %q, want the first one", got)
		}
	}
	r.wantCalls(1, 1, 1, 1)
}

// A payment that was charged without an answer has nothing stored to repeat.
func TestWithheldAnswerIsNotServedAgain(t *testing.T) {
	r := newRig(t)
	r.m.err = mirror.ErrNotConfirmed
	header := r.pay(smallAmount)
	wantError(t, r.post(smallBody, header), http.StatusBadGateway, codePaymentUnconfirmed)
	r.m.err = nil
	wantError(t, r.post(smallBody, header), http.StatusConflict, codePaymentReplayed)
	r.wantCalls(1, 1, 1, 1)
}

// With every slot taken, a paid request is turned away before the facilitator
// or the model is called, and an unpaid one still gets its price.
func TestInFlightCap(t *testing.T) {
	r := newRig(t, func(c *Config) { c.MaxInFlight = 1 })
	entered, proceed := make(chan struct{}), make(chan struct{})
	r.u.hook = func(context.Context) error {
		close(entered)
		<-proceed
		return nil
	}
	first := make(chan *httptest.ResponseRecorder)
	go func() { first <- r.post(smallBody, r.pay(smallAmount)) }()
	<-entered

	second := r.pay(smallAmount)
	rec := r.post(smallBody, second)
	wantError(t, rec, http.StatusServiceUnavailable, codeOverloaded)
	if rec.Header().Get("Retry-After") == "" {
		t.Error("503 without Retry-After")
	}
	wantRequired(t, r.post(smallBody), smallAmount, reasonPaymentRequired)
	r.wantCalls(1, 1, 0, 0)

	close(proceed)
	if rec := <-first; rec.Code != http.StatusOK {
		t.Errorf("first: status = %d, body = %s", rec.Code, rec.Body)
	}
	// The slot is free again and the turned-away payment was not spent.
	r.u.hook = nil
	if rec := r.post(smallBody, second); rec.Code != http.StatusOK {
		t.Errorf("after the slot was freed: status = %d, body = %s", rec.Code, rec.Body)
	}
}

func TestReplayConcurrent(t *testing.T) {
	r := newRig(t)
	entered, proceed := make(chan struct{}), make(chan struct{})
	r.u.hook = func(context.Context) error {
		close(entered)
		<-proceed
		return nil
	}
	header := r.pay(smallAmount)
	first := make(chan *httptest.ResponseRecorder)
	go func() { first <- r.post(smallBody, header) }()

	<-entered
	wantError(t, r.post(smallBody, header), http.StatusConflict, codePaymentReplayed)
	close(proceed)
	if rec := <-first; rec.Code != http.StatusOK {
		t.Errorf("first: status = %d, body = %s", rec.Code, rec.Body)
	}
	r.wantCalls(1, 1, 1, 1)
}

// Two payments with different bytes that settle as one transaction pay once.
func TestSameTransactionFromAnotherPayment(t *testing.T) {
	r := newRig(t)
	spellings := []string{
		fmt.Sprintf("0.0.1001@%d.5", testNow),
		fmt.Sprintf("0.0.1001@%d.000000005", testNow),
		fmt.Sprintf("0.0.1001@%d.5", testNow),
	}
	r.f.settle = func() (x402.SettleResult, error) {
		return settled(spellings[len(r.f.settles)-1]), nil
	}
	if rec := r.post(smallBody, r.pay(smallAmount)); rec.Code != http.StatusOK {
		t.Fatalf("status = %d, body = %s", rec.Code, rec.Body)
	}
	rec := r.post(smallBody, r.pay(smallAmount))
	wantError(t, rec, http.StatusConflict, codePaymentReplayed)
	if rec.Header().Get(x402.HeaderResponse) == "" {
		t.Error("no PAYMENT-RESPONSE on the transaction replay")
	}
	r.wantCalls(2, 2, 2, 1)

	// Still recorded while the valid start is fresh enough to be accepted.
	r.clock.Advance(4*time.Minute + 59*time.Second)
	wantError(t, r.post(smallBody, r.pay(smallAmount)), http.StatusConflict, codePaymentReplayed)
	r.wantCalls(3, 3, 3, 1)
}

func TestTransactionFreshness(t *testing.T) {
	tests := []struct {
		name   string
		tx     string
		status int
		code   string
	}{
		{"now", fmt.Sprintf("0.0.1001@%d.0", testNow), 200, ""},
		{"5 minutes old", fmt.Sprintf("0.0.1001@%d.999999999", testNow-300), 200, ""},
		{"older than 5 minutes", fmt.Sprintf("0.0.1001@%d.999999999", testNow-301), 502, codeTransactionRejected},
		{"1 minute ahead", fmt.Sprintf("0.0.1001@%d.0", testNow+60), 200, ""},
		{"more than 1 minute ahead", fmt.Sprintf("0.0.1001@%d.0", testNow+61), 502, codeTransactionRejected},
		{"far future", "0.0.1001@9223372036854775807.0", 502, codeTransactionRejected},
		{"leading zero in the account", fmt.Sprintf("0.0.01001@%d.0", testNow), 502, codeTransactionRejected},
		{"leading zero in the seconds", fmt.Sprintf("0.0.1001@0%d.0", testNow), 502, codeTransactionRejected},
		{"seconds overflow", "0.0.1001@9223372036854775808.0", 502, codeTransactionRejected},
		{"no nanos", fmt.Sprintf("0.0.1001@%d", testNow), 502, codeTransactionRejected},
		{"ten nanos digits", fmt.Sprintf("0.0.1001@%d.0000000001", testNow), 502, codeTransactionRejected},
		{"mirror node form", fmt.Sprintf("0.0.1001-%d-000000001", testNow), 502, codeTransactionRejected},
		{"signed", fmt.Sprintf("0.0.1001@+%d.1", testNow), 502, codeTransactionRejected},
		{"two accounts", fmt.Sprintf("0.0.1001@0.0.1002@%d.1", testNow), 502, codeTransactionRejected},
		{"short account", fmt.Sprintf("0.1001@%d.1", testNow), 502, codeTransactionRejected},
		{"words", "not a transaction", 502, codeTransactionRejected},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			r := newRig(t)
			r.f.settle = func() (x402.SettleResult, error) { return settled(tt.tx), nil }
			rec := r.post(smallBody, r.pay(smallAmount))
			if tt.status == http.StatusOK {
				if rec.Code != http.StatusOK {
					t.Errorf("status = %d, body = %s", rec.Code, rec.Body)
				}
				r.wantCalls(1, 1, 1, 1)
				return
			}
			wantError(t, rec, tt.status, tt.code)
			if rec.Header().Get(x402.HeaderResponse) == "" {
				t.Error("no PAYMENT-RESPONSE")
			}
			r.wantCalls(1, 1, 1, 0)
		})
	}

	t.Run("oversized transaction ID gets no header", func(t *testing.T) {
		r := newRig(t)
		r.f.settle = func() (x402.SettleResult, error) { return settled(strings.Repeat("9", 5000)), nil }
		rec := r.post(smallBody, r.pay(smallAmount))
		wantError(t, rec, http.StatusBadGateway, codeTransactionRejected)
		if rec.Header().Get(x402.HeaderResponse) != "" {
			t.Error("PAYMENT-RESPONSE carries an oversized value")
		}
	})
}

// Once a transaction ID is forgotten its valid start is too old to be taken
// again, so the two checks leave no gap.
func TestTransactionRefusedAfterRetention(t *testing.T) {
	r := newRig(t)
	tx := fmt.Sprintf("0.0.1001@%d.1", testNow+60)
	r.f.settle = func() (x402.SettleResult, error) { return settled(tx), nil }
	if rec := r.post(smallBody, r.pay(smallAmount)); rec.Code != http.StatusOK {
		t.Fatalf("status = %d, body = %s", rec.Code, rec.Body)
	}
	for _, step := range []time.Duration{6 * time.Minute, 4*time.Minute + time.Second, time.Hour} {
		r.clock.Advance(step)
		rec := r.post(smallBody, r.pay(smallAmount))
		if rec.Code != http.StatusConflict && rec.Code != http.StatusBadGateway {
			t.Errorf("after %v more: status = %d, body = %s", step, rec.Code, rec.Body)
		}
	}
	if got := r.m.count(); got != 1 {
		t.Errorf("confirm calls = %d, want 1", got)
	}
}

func TestGuardStaysBounded(t *testing.T) {
	r := newRig(t)
	for range 20 {
		if rec := r.post(smallBody, r.pay(smallAmount)); rec.Code != http.StatusOK {
			t.Fatalf("status = %d, body = %s", rec.Code, rec.Body)
		}
	}
	r.clock.Advance(txRetention + sweepInterval)
	if rec := r.post(smallBody, r.pay(smallAmount)); rec.Code != http.StatusOK {
		t.Fatalf("status = %d, body = %s", rec.Code, rec.Body)
	}
	r.s.guard.mu.Lock()
	defer r.s.guard.mu.Unlock()
	if len(r.s.guard.claims) != 1 || len(r.s.guard.txs) != 1 {
		t.Errorf("claims = %d, transactions = %d, want 1 and 1", len(r.s.guard.claims), len(r.s.guard.txs))
	}
}

func TestModels(t *testing.T) {
	r := newRig(t)
	rec := r.get("/v1/models")
	if rec.Code != http.StatusOK || rec.Header().Get("Content-Type") != "application/json" {
		t.Fatalf("status = %d, content type = %q", rec.Code, rec.Header().Get("Content-Type"))
	}
	want := `{"object":"list","data":[{"id":"llama","object":"model","created":7,"owned_by":"me"},{"id":"gemma","object":"model"}]}`
	if got := strings.TrimSpace(rec.Body.String()); got != want {
		t.Errorf("body = %s, want %s", got, want)
	}
	if got := rec.Header().Get("Access-Control-Allow-Origin"); got != "*" {
		t.Errorf("Access-Control-Allow-Origin = %q, want *", got)
	}
	r.wantCalls(0, 0, 0, 0)
}

func TestModelsEmptyList(t *testing.T) {
	r := newRig(t)
	r.u.models = []upstream.Model{{ID: "free"}}
	rec := r.get("/v1/models")
	if got := strings.TrimSpace(rec.Body.String()); rec.Code != http.StatusOK || got != `{"object":"list","data":[]}` {
		t.Errorf("status = %d, body = %s", rec.Code, got)
	}
}

func TestModelsRefresh(t *testing.T) {
	r := newRig(t)
	listsGemma := func() bool {
		return strings.Contains(r.get("/v1/models").Body.String(), `"gemma"`)
	}
	modelsCalls := func() int {
		r.u.mu.Lock()
		defer r.u.mu.Unlock()
		return r.u.modelsCalls
	}
	setModels := func(models []upstream.Model, err error) {
		r.u.mu.Lock()
		defer r.u.mu.Unlock()
		r.u.models, r.u.modelsErr = models, err
	}

	if !listsGemma() {
		t.Fatal("gemma is not listed")
	}
	setModels([]upstream.Model{{ID: "llama"}}, nil)
	r.clock.Advance(59 * time.Second)
	if !listsGemma() || modelsCalls() != 1 {
		t.Errorf("refreshed before ModelsRefresh: %d calls", modelsCalls())
	}
	r.clock.Advance(time.Second)
	if listsGemma() || modelsCalls() != 2 {
		t.Errorf("not refreshed after ModelsRefresh: %d calls", modelsCalls())
	}
	// A model that left the upstream's list is no longer sold.
	wantError(t, r.post(smallBody, r.pay(smallAmount)), http.StatusNotFound, codeModelNotFound)

	// A failed refresh keeps the copy and is retried after a short pause.
	setModels(nil, errors.New("upstream: models: status 503"))
	r.clock.Advance(time.Minute)
	if rec := r.get("/v1/models"); rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), `"llama"`) {
		t.Errorf("stale copy not served: %d %s", rec.Code, rec.Body)
	}
	if modelsCalls() != 3 || !strings.Contains(r.logs.String(), "model list refresh failed") {
		t.Errorf("calls = %d, logs = %s", modelsCalls(), r.logs)
	}
	r.get("/v1/models")
	if modelsCalls() != 3 {
		t.Errorf("failed refresh repeated at once: %d calls", modelsCalls())
	}
	setModels([]upstream.Model{{ID: "gemma"}}, nil)
	r.clock.Advance(modelsRetry)
	if !listsGemma() || modelsCalls() != 4 {
		t.Errorf("not refreshed after the retry pause: %d calls", modelsCalls())
	}
}

func TestModelsNeverLoaded(t *testing.T) {
	r := newRig(t)
	r.u.modelsErr = errors.New("upstream: models: dial tcp: refused")
	rec := r.get("/v1/models")
	wantError(t, rec, http.StatusBadGateway, codeUpstreamUnavailable)
	if strings.Contains(rec.Body.String(), "refused") {
		t.Errorf("upstream text in the body: %s", rec.Body)
	}
	wantError(t, r.post(smallBody, r.pay(smallAmount)), http.StatusBadGateway, codeUpstreamUnavailable)
	r.wantCalls(0, 0, 0, 0)

	r.u.mu.Lock()
	r.u.modelsErr = nil
	r.u.mu.Unlock()
	r.clock.Advance(modelsRetry)
	if rec := r.post(smallBody, r.pay(smallAmount)); rec.Code != http.StatusOK {
		t.Errorf("after recovery: status = %d, body = %s", rec.Code, rec.Body)
	}
}

// blockingModels is an upstream whose model list call waits for a signal.
type blockingModels struct {
	*fakeUpstream
	entered chan struct{}
	proceed chan struct{}
}

func (b *blockingModels) Models(ctx context.Context) ([]upstream.Model, error) {
	b.entered <- struct{}{}
	<-b.proceed
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	return b.fakeUpstream.Models(ctx)
}

// Requests that arrive during the first load wait for it instead of starting
// their own, and a caller that gives up does not fail the load for the others.
func TestModelsSingleRefresh(t *testing.T) {
	r := newRig(t)
	b := &blockingModels{fakeUpstream: r.u, entered: make(chan struct{}), proceed: make(chan struct{})}
	r.s.u = b

	ctx, cancel := context.WithCancel(context.Background())
	results := make(chan int, 3)
	go func() {
		rec := httptest.NewRecorder()
		r.h.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/v1/models", nil).WithContext(ctx))
		results <- rec.Code
	}()
	<-b.entered
	cancel()
	for range 2 {
		go func() { results <- r.get("/v1/models").Code }()
	}
	// Give the waiters time to reach the wait; a second load would block on
	// entered and fail the call count below.
	time.Sleep(50 * time.Millisecond)
	close(b.proceed)
	for range 3 {
		select {
		case code := <-results:
			if code != http.StatusOK {
				t.Errorf("status = %d", code)
			}
		case <-b.entered:
			t.Fatal("a second refresh started")
		}
	}
	r.u.mu.Lock()
	defer r.u.mu.Unlock()
	if r.u.modelsCalls != 1 {
		t.Errorf("models calls = %d, want 1", r.u.modelsCalls)
	}
}

func TestLogging(t *testing.T) {
	r := newRig(t)
	const txBytes = "these are the signed transaction bytes"
	header := payment(t, r.requirements(smallAmount), txBytes)
	txBase64 := base64.StdEncoding.EncodeToString([]byte(txBytes))

	var responses []*httptest.ResponseRecorder
	step := func(wantStatus int, rec *httptest.ResponseRecorder) {
		t.Helper()
		if rec.Code != wantStatus {
			t.Fatalf("status = %d, want %d, body = %s", rec.Code, wantStatus, rec.Body)
		}
		responses = append(responses, rec)
	}
	wantOutcomes := []string{
		"payment_required", "invalid_request", "unknown_model", "payment_mismatch", "verify_failed",
		"upstream_auth", "upstream_error", "served", "served_again", "replay", "confirm_failed", "settle_failed",
	}

	step(402, r.post(smallBody))
	step(400, r.post(`{"model":"gemma","n":3,"messages":[{"role":"user","content":"a very private question"}]}`, header))
	step(404, r.post(`{"model":"`+strings.Repeat("m", 300)+`","messages":[{"role":"user","content":"a very private question"}]}`, header))
	step(402, r.post(largeBody, header))
	r.f.verifyErr = errors.New("facilitator /verify: HTTP 500")
	step(502, r.post(smallBody, header))
	r.f.verifyErr = nil
	r.u.set(upstream.Result{Status: 401, Body: []byte("bad key")}, nil)
	step(502, r.post(smallBody, header))
	r.u.set(upstream.Result{Status: 500, Body: []byte("oom")}, nil)
	step(500, r.post(smallBody, header))
	r.u.set(upstream.Result{Status: 200, Body: []byte(answerBody)}, nil)
	step(200, r.post(smallBody, header))
	step(200, r.post(smallBody, header))
	step(409, r.post(smallBody+"\n", header))
	r.m.err = mirror.ErrNotConfirmed
	step(502, r.post(smallBody, r.pay(smallAmount)))
	r.f.settle = func() (x402.SettleResult, error) {
		return x402.SettleResult{}, errors.New("facilitator /settle: HTTP 500")
	}
	step(502, r.post(smallBody, r.pay(smallAmount)))

	lines := strings.Split(strings.TrimSpace(r.logs.String()), "\n")
	if len(lines) != len(wantOutcomes) {
		t.Fatalf("%d log lines for %d requests:\n%s", len(lines), len(wantOutcomes), r.logs)
	}
	entries := make([]map[string]any, len(lines))
	for i, line := range lines {
		if err := json.Unmarshal([]byte(line), &entries[i]); err != nil {
			t.Fatalf("log line %q: %v", line, err)
		}
		if entries[i]["outcome"] != wantOutcomes[i] || entries[i]["status"] != float64(responses[i].Code) {
			t.Errorf("line %d: outcome = %v, status = %v, want %s and %d", i, entries[i]["outcome"], entries[i]["status"], wantOutcomes[i], responses[i].Code)
		}
		if _, ok := entries[i]["duration_ms"]; !ok {
			t.Errorf("line %d has no duration_ms", i)
		}
	}

	served := entries[7]
	wantAttrs := map[string]any{
		"level": "INFO", "model": "gemma", "amount": smallAmount, "payer": "0.0.1001",
		"transaction": fmt.Sprintf("0.0.1001@%d.1", testNow), "upstream_status": float64(200),
		"upstream_ms": float64(0), "settle_ms": float64(0), "confirm_ms": float64(0),
	}
	for key, want := range wantAttrs {
		if served[key] != want {
			t.Errorf("served line: %s = %v, want %v", key, served[key], want)
		}
	}
	if model, _ := entries[2]["model"].(string); len(model) != maxLogValue {
		t.Errorf("logged model name is %d bytes long", len(model))
	}
	for i, level := range map[int]string{4: "ERROR", 5: "ERROR", 10: "ERROR", 11: "ERROR"} {
		if entries[i]["level"] != level {
			t.Errorf("line %d: level = %v, want %s", i, entries[i]["level"], level)
		}
	}
	if entries[10]["transaction"] == nil || entries[10]["err"] == nil {
		t.Errorf("confirm failure line lacks the transaction or the error: %v", entries[10])
	}
	if _, ok := entries[6]["settle_ms"]; ok {
		t.Errorf("settle duration logged for an unsettled request: %v", entries[6])
	}

	secrets := []string{header, header[:40], txBase64, bodySecret}
	for _, secret := range secrets {
		if strings.Contains(r.logs.String(), secret) {
			t.Errorf("the log contains %q", secret)
		}
		for i, rec := range responses {
			if strings.Contains(rec.Body.String(), secret) {
				t.Errorf("response %d contains %q: %s", i, secret, rec.Body)
			}
		}
	}
}
