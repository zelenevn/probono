package server

import (
	"context"
	"encoding/json"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"reflect"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/zelenevn/probono/backend/auditor/internal/delist"
	"github.com/zelenevn/probono/backend/auditor/internal/fake"
	"github.com/zelenevn/probono/backend/auditor/internal/indexer"
	"github.com/zelenevn/probono/backend/auditor/internal/outbox"
	"github.com/zelenevn/probono/backend/auditor/internal/reference"
	"github.com/zelenevn/probono/backend/auditor/internal/registry"
	"github.com/zelenevn/probono/backend/auditor/internal/service"
	"github.com/zelenevn/probono/backend/auditor/internal/store"
	"github.com/zelenevn/probono/backend/auditor/internal/worker"
	"github.com/zelenevn/probono/packages/shared"
)

const (
	honest        = "honest.providers.probono.eth"
	honestAccount = "0.0.2001"
	stranger      = "stranger.providers.probono.eth"
	answer        = "Paris is the capital of France."
)

// A second registered model, which no worker serves unless a test starts
// one.
const (
	otherModel     = "cdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcd"
	otherModelName = "qwen2.5:7b"
)

// harness is an auditor on a database of its own, with one worker for the
// main model, between a fake indexer, a fake reference server and a fake
// ledger.
type harness struct {
	t       *testing.T
	indexer *fake.Indexer
	ref     *fake.Reference
	ledger  *fake.Ledger
	store   *store.Store
	api     string
	// stops ends the loops and the workers, in reverse order.
	stops []func()
}

type options struct {
	token string
	topic []shared.TopicMessage
	// noWorker leaves the main model without a worker.
	noWorker bool
}

var quiet = slog.New(slog.NewTextHandler(io.Discard, nil))

func newHarness(t *testing.T, opt options) *harness {
	t.Helper()
	databaseURL := fake.Database(t)
	h := &harness{t: t, indexer: fake.NewIndexer(t), ref: fake.NewReference(t), ledger: fake.NewLedger()}
	ctx, cancel := context.WithTimeout(context.Background(), 60*time.Second)
	defer cancel()
	db, err := store.Connect(ctx, databaseURL)
	if err != nil {
		t.Fatal(err)
	}
	h.store = db
	if _, err := db.Migrate(ctx); err != nil {
		t.Fatal(err)
	}
	delisting := delist.NewRunner(nil, db, quiet, 2*time.Millisecond, time.Millisecond, 10*time.Millisecond)
	svc := service.New(service.Options{
		Account: fake.Auditor, Topic: fake.Topic,
		Registry: &registry.Registry{
			Models:    map[string]registry.Model{fake.ModelHash: {Name: fake.Model}, otherModel: {Name: otherModelName}},
			Providers: map[string]registry.Provider{honest: {Account: honestAccount}},
		},
		Payments: indexer.New(h.indexer.URL, http.DefaultClient),
		Store:    db, Log: quiet, Poll: 2 * time.Millisecond,
	})
	if err := svc.Reconcile(ctx, opt.topic); err != nil {
		t.Fatal(err)
	}
	publisher := outbox.New(db, h.ledger, quiet, 2*time.Millisecond)
	for _, work := range []func(context.Context){publisher.Run, svc.Run, delisting.Run} {
		h.run(work)
	}
	if !opt.noWorker {
		h.worker("w1", map[string]string{fake.ModelHash: fake.ReferenceModel})
	}
	srv := httptest.NewServer(New(svc, opt.token, quiet).Handler())
	t.Cleanup(func() {
		srv.Close()
		for _, stop := range slices.Backward(h.stops) {
			stop()
		}
		db.Close()
	})
	h.api = srv.URL
	return h
}

// run starts a loop that the end of the test stops.
func (h *harness) run(work func(context.Context)) {
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() { work(ctx); close(done) }()
	h.stops = append(h.stops, func() { cancel(); <-done })
}

// worker starts a worker on the harness's reference server.
func (h *harness) worker(id string, models map[string]string) {
	w := worker.New(worker.Options{
		ID: id, Models: models, Queue: h.store,
		Reference:        reference.New(h.ref.URL, "ref-key", http.DefaultClient),
		ReferenceTimeout: 2 * time.Second, Lease: 30 * time.Second, Log: quiet,
		Poll: 2 * time.Millisecond, Heartbeat: 5 * time.Millisecond,
		MinBackoff: 5 * time.Millisecond, MaxBackoff: 20 * time.Millisecond,
	})
	h.run(w.Run)
}

// call builds call n to the honest provider and has the indexer show it as
// matched.
func (h *harness) call(n int) fake.Call {
	c := fake.NewCall(h.t, n, honest, honestAccount, answer)
	h.indexer.Payment(h.t, c, "matched", fake.Topic)
	return c
}

type reply struct {
	status int
	header http.Header
	body   string
	// Either of these is set, by the body's shape.
	Error struct{ Code, Message string }
	Audit service.AuditView
}

func (h *harness) do(method, path, token, body string) reply {
	h.t.Helper()
	req, err := http.NewRequest(method, h.api+path, strings.NewReader(body))
	if err != nil {
		h.t.Fatal(err)
	}
	if token != "" {
		req.Header.Set("Authorization", "Bearer "+token)
	}
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		h.t.Fatal(err)
	}
	defer resp.Body.Close()
	raw, _ := io.ReadAll(resp.Body)
	r := reply{status: resp.StatusCode, header: resp.Header, body: string(raw)}
	if resp.Header.Get("Content-Type") != "application/json" {
		h.t.Errorf("%s %s: Content-Type = %q", method, path, resp.Header.Get("Content-Type"))
	}
	if err := json.Unmarshal(raw, &r); err != nil {
		h.t.Fatalf("%s %s: body is not JSON: %s", method, path, raw)
	}
	return r
}

func (h *harness) post(body string) reply { return h.do(http.MethodPost, "/audits", "", body) }

func (h *harness) audit(txID string) service.AuditView {
	h.t.Helper()
	r := h.do(http.MethodGet, "/audits/"+txID, "", "")
	if r.status != http.StatusOK {
		h.t.Fatalf("GET /audits/%s = %d %s", txID, r.status, r.body)
	}
	return r.Audit
}

// done waits until the audit's result is on the topic.
func (h *harness) done(txID string) service.AuditView {
	h.t.Helper()
	fake.Eventually(h.t, "the audit of "+txID+" to be posted", func() bool {
		return h.audit(txID).State == store.Posted
	})
	return h.audit(txID)
}

func (h *harness) providers() []service.ProviderView {
	h.t.Helper()
	resp, err := http.Get(h.api + "/providers")
	if err != nil {
		h.t.Fatal(err)
	}
	defer resp.Body.Close()
	var body struct{ Providers []service.ProviderView }
	if err := json.NewDecoder(resp.Body).Decode(&body); err != nil || resp.StatusCode != http.StatusOK {
		h.t.Fatalf("GET /providers = %d, %v", resp.StatusCode, err)
	}
	return body.Providers
}

// untouched checks that a refusal left nothing behind.
func (h *harness) untouched(name, txID string) {
	h.t.Helper()
	if r := h.do(http.MethodGet, "/audits/"+txID, "", ""); r.status != http.StatusNotFound || r.Error.Code != "audit_not_found" {
		h.t.Errorf("%s: the audit exists: %d %s", name, r.status, r.body)
	}
	if posted := h.ledger.Messages(); len(posted) != 0 {
		h.t.Errorf("%s: %d messages were posted", name, len(posted))
	}
	if asked := h.ref.Requests(); len(asked) != 0 {
		h.t.Errorf("%s: the reference model was run", name)
	}
	want := service.ProviderView{Provider: honest, Account: honestAccount, Score: 60}
	if got := h.providers(); len(got) != 1 || !reflect.DeepEqual(got[0], want) {
		h.t.Errorf("%s: providers = %+v", name, got)
	}
}

func TestRefusals(t *testing.T) {
	// Each case changes what the indexer shows or what is posted for call 1,
	// and names the answer.
	tests := []struct {
		name       string
		edit       func(h *harness, c *fake.Call) (body string)
		status     int
		code       string
		retryAfter string
	}{
		{name: "the body is not JSON",
			edit:   func(h *harness, c *fake.Call) string { return "{" },
			status: 400, code: "invalid_body"},
		{name: "the body has an unknown field",
			edit: func(h *harness, c *fake.Call) string {
				return strings.Replace(c.Body(t), `{`, `{"extra":1,`, 1)
			},
			status: 400, code: "invalid_body"},
		{name: "the body has no response",
			edit: func(h *harness, c *fake.Call) string {
				raw, _ := json.Marshal(map[string]any{"txId": c.TxID, "request": c.Request})
				return string(raw)
			},
			status: 400, code: "invalid_body"},
		{name: "the transaction ID is in the SDK form",
			edit: func(h *harness, c *fake.Call) string {
				return strings.Replace(c.Body(t), c.TxID, "0.0.9001@1796402001.000000001", 1)
			},
			status: 400, code: "invalid_tx_id"},
		{name: "the request has a field the canonical request does not",
			edit: func(h *harness, c *fake.Call) string {
				return strings.Replace(c.Body(t), `"request":{`, `"request":{"max_tokens":5,`, 1)
			},
			status: 400, code: "invalid_request"},
		{name: "the request has a temperature other than 0",
			edit: func(h *harness, c *fake.Call) string {
				return strings.Replace(c.Body(t), `"temperature":0`, `"temperature":1`, 1)
			},
			status: 400, code: "invalid_request"},

		{name: "the indexer does not know the payment",
			edit: func(h *harness, c *fake.Call) string {
				h.indexer.Set(c.TxID, 404, `{"error":{"code":"payment_not_found","message":"no"}}`)
				return c.Body(t)
			},
			status: 412, code: "payment_not_indexed", retryAfter: "15"},
		{name: "the payment has no receipt yet",
			edit: func(h *harness, c *fake.Call) string {
				h.indexer.Payment(t, *c, "settled", fake.Topic)
				return c.Body(t)
			},
			status: 412, code: "receipt_pending", retryAfter: "15"},
		{name: "the payment got no receipt within the window",
			edit: func(h *harness, c *fake.Call) string {
				h.indexer.Payment(t, *c, "unmatched", fake.Topic)
				return c.Body(t)
			},
			status: 412, code: "receipt_missing"},
		{name: "the indexer answers 500",
			edit: func(h *harness, c *fake.Call) string {
				h.indexer.Set(c.TxID, 500, `{"error":{"code":"internal","message":"boom"}}`)
				return c.Body(t)
			},
			status: 503, code: "indexer_unavailable"},
		{name: "the indexer has no such route",
			edit: func(h *harness, c *fake.Call) string {
				h.indexer.Set(c.TxID, 404, `404 page not found`)
				return c.Body(t)
			},
			status: 503, code: "indexer_unavailable"},
		{name: "the indexer answers something else than JSON",
			edit: func(h *harness, c *fake.Call) string {
				h.indexer.Set(c.TxID, 200, `<html>`)
				return c.Body(t)
			},
			status: 503, code: "indexer_unavailable"},
		{name: "a matched payment without its receipt",
			edit: func(h *harness, c *fake.Call) string {
				h.indexer.Set(c.TxID, 200, `{"payment":{"txId":"`+c.TxID+`","payee":"`+c.Payee+`","status":"matched"},"receiptMessage":null,"receiptTopic":"`+fake.Topic+`"}`)
				return c.Body(t)
			},
			status: 503, code: "indexer_unavailable"},
		{name: "the receipt names another payment",
			edit: func(h *harness, c *fake.Call) string {
				other := *c
				other.Receipt.TxID = "0.0.9001-1796402999-000000999"
				h.indexer.Payment(t, other, "matched", fake.Topic)
				return c.Body(t)
			},
			status: 503, code: "indexer_unavailable"},
		{name: "the indexer matches receipts on another topic",
			edit: func(h *harness, c *fake.Call) string {
				h.indexer.Payment(t, *c, "matched", "0.0.11726414")
				return c.Body(t)
			},
			status: 503, code: "receipt_topic_mismatch"},
		{name: "another topic is refused before the payment's state is read",
			edit: func(h *harness, c *fake.Call) string {
				h.indexer.Payment(t, *c, "settled", "0.0.11726414")
				return c.Body(t)
			},
			status: 503, code: "receipt_topic_mismatch"},

		{name: "the request is not the one the receipt was written for",
			edit: func(h *harness, c *fake.Call) string {
				c.Request.Messages[0].Content = "another question"
				return c.Body(t)
			},
			status: 422, code: "hash_mismatch"},
		{name: "the response is not the one the receipt was written for",
			edit: func(h *harness, c *fake.Call) string {
				c.Response += " "
				return c.Body(t)
			},
			status: 422, code: "hash_mismatch"},
		{name: "the receipt names another model than the request",
			edit: func(h *harness, c *fake.Call) string {
				c.Receipt.Model = "llama3.2:1b"
				h.indexer.Payment(t, *c, "matched", fake.Topic)
				return c.Body(t)
			},
			status: 422, code: "receipt_mismatch"},
		{name: "the receipt names another seed than the request",
			edit: func(h *harness, c *fake.Call) string {
				c.Receipt.Seed++
				h.indexer.Payment(t, *c, "matched", fake.Topic)
				return c.Body(t)
			},
			status: 422, code: "receipt_mismatch"},
		{name: "the provider is not registered",
			edit: func(h *harness, c *fake.Call) string {
				c.Receipt.Provider = stranger
				h.indexer.Payment(t, *c, "matched", fake.Topic)
				return c.Body(t)
			},
			status: 422, code: "provider_unknown"},
		{name: "the payment went to another account than the provider's",
			edit: func(h *harness, c *fake.Call) string {
				c.Payee = "0.0.6666"
				h.indexer.Payment(t, *c, "matched", fake.Topic)
				return c.Body(t)
			},
			status: 422, code: "payee_mismatch"},
		{name: "a private model's receipt (64 zeros) is not audited",
			edit: func(h *harness, c *fake.Call) string {
				c.Receipt.ModelHash = strings.Repeat("0", 64)
				h.indexer.Payment(t, *c, "matched", fake.Topic)
				return c.Body(t)
			},
			status: 422, code: "model_not_audited"},
		{name: "the model hash is not registered",
			edit: func(h *harness, c *fake.Call) string {
				c.Receipt.ModelHash = strings.Repeat("9e", 32)
				h.indexer.Payment(t, *c, "matched", fake.Topic)
				return c.Body(t)
			},
			status: 422, code: "model_unknown"},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			h := newHarness(t, options{})
			c := h.call(1)
			r := h.post(tt.edit(h, &c))
			if r.status != tt.status || r.Error.Code != tt.code || r.Error.Message == "" {
				t.Errorf("POST /audits = %d %s, want %d %s", r.status, r.body, tt.status, tt.code)
			}
			if got := r.header.Get("Retry-After"); got != tt.retryAfter {
				t.Errorf("Retry-After = %q, want %q", got, tt.retryAfter)
			}
			h.untouched(tt.name, c.TxID)
		})
	}
}

// The receipt's hash is registered under another model name than the
// receipt and the request carry.
func TestRefusesModelMismatch(t *testing.T) {
	h := newHarness(t, options{})
	c := fake.NewCall(t, 1, honest, honestAccount, answer)
	c.Request.Model = "llama3.2:1b"
	c.Receipt.Model = "llama3.2:1b"
	c.Receipt.ReqHash, _ = shared.ReqHash(c.Request)
	h.indexer.Payment(t, c, "matched", fake.Topic)
	if r := h.post(c.Body(t)); r.status != 422 || r.Error.Code != "model_mismatch" {
		t.Errorf("POST /audits = %d %s", r.status, r.body)
	}
	h.untouched("model mismatch", c.TxID)
}

func TestRefusesDelistedProviderAndAuditedPayment(t *testing.T) {
	audited := fake.NewCall(t, 7, honest, honestAccount, answer)
	h := newHarness(t, options{topic: []shared.TopicMessage{
		{SequenceNumber: 1, Payer: fake.Auditor, Message: shared.AuditResult{V: 1, Type: "audit.result", TxID: audited.TxID, Provider: honest, Verdict: "pass", Method: service.Method}},
		{SequenceNumber: 2, Payer: fake.Auditor, Message: shared.ProviderDelisted{V: 1, Type: "provider.delisted", Provider: honest, Reason: "by hand"}},
	}})
	c := h.call(1)
	if r := h.post(c.Body(t)); r.status != 422 || r.Error.Code != "provider_delisted" {
		t.Errorf("POST /audits = %d %s", r.status, r.body)
	}
	// A payment whose result is on the topic gets no second one, even with
	// the audit record gone.
	h.indexer.Payment(t, audited, "matched", fake.Topic)
	if r := h.post(audited.Body(t)); r.status != 409 || r.Error.Code != "already_audited" {
		t.Errorf("POST /audits for an audited payment = %d %s", r.status, r.body)
	}
	if len(h.ledger.Messages()) != 0 || len(h.ref.Requests()) != 0 {
		t.Error("a refusal posted a message or ran the model")
	}
	got := h.providers()
	want := service.ProviderView{Provider: honest, Account: honestAccount, Score: 61, Passes: 1, Delisted: true,
		Delisting: &service.Delisting{Reason: "by hand", Message: service.MessagePosted, Actions: []service.Action{}}}
	if len(got) != 1 || !reflect.DeepEqual(got[0], want) {
		t.Errorf("providers = %+v", got[0])
	}
}

func TestToken(t *testing.T) {
	h := newHarness(t, options{token: "s3cret"})
	c := h.call(1)
	h.ref.Script(func(int, fake.ChatRequest) (int, string) { return 200, fake.Content(answer) })
	for _, token := range []string{"", "wrong", "s3cret2", "S3CRET"} {
		r := h.do(http.MethodPost, "/audits", token, c.Body(t))
		if r.status != http.StatusUnauthorized || r.Error.Code != "unauthorized" || strings.Contains(r.body, "s3cret") {
			t.Errorf("token %q: %d %s", token, r.status, r.body)
		}
	}
	if len(h.indexer.Asked()) != 0 {
		t.Error("the indexer was asked for an unauthorized request")
	}
	if r := h.do(http.MethodPost, "/audits", "s3cret", c.Body(t)); r.status != http.StatusAccepted {
		t.Fatalf("with the token: %d %s", r.status, r.body)
	}
	// The GETs stay public.
	for _, path := range []string{"/audits/" + c.TxID, "/providers", "/healthz"} {
		resp, err := http.Get(h.api + path)
		if err != nil {
			t.Fatal(err)
		}
		resp.Body.Close()
		if resp.StatusCode != http.StatusOK || resp.Header.Get("Access-Control-Allow-Origin") != "*" {
			t.Errorf("GET %s without a token = %d", path, resp.StatusCode)
		}
	}
}

func TestErrorsHaveOneShape(t *testing.T) {
	h := newHarness(t, options{})
	tests := []struct {
		method, path string
		status       int
		code         string
	}{
		{http.MethodGet, "/nowhere", 404, "not_found"},
		{http.MethodGet, "/audits", 405, "method_not_allowed"},
		{http.MethodPost, "/providers", 405, "method_not_allowed"},
		{http.MethodDelete, "/audits/0.0.9001-1796402001-000000001", 405, "method_not_allowed"},
		{http.MethodGet, "/audits/nonsense", 400, "invalid_tx_id"},
		{http.MethodGet, "/audits/0.0.9001-1796402001-000000001", 404, "audit_not_found"},
	}
	for _, tt := range tests {
		r := h.do(tt.method, tt.path, "", "")
		if r.status != tt.status || r.Error.Code != tt.code || r.Error.Message == "" {
			t.Errorf("%s %s = %d %s, want %d %s", tt.method, tt.path, r.status, r.body, tt.status, tt.code)
		}
	}
	big := `{"txId":"x","request":{},"response":"` + strings.Repeat("a", MaxBodyBytes) + `"}`
	if r := h.post(big); r.status != http.StatusRequestEntityTooLarge || r.Error.Code != "body_too_large" {
		t.Errorf("a body over the cap = %d %s", r.status, r.Error.Code)
	}
}

func TestPassAndTheMessagePosted(t *testing.T) {
	h := newHarness(t, options{})
	h.ref.Script(func(int, fake.ChatRequest) (int, string) { return 200, fake.Content(answer) })
	c := h.call(1)

	r := h.post(c.Body(t))
	if r.status != http.StatusAccepted || r.Audit.TxID != c.TxID || r.Audit.Provider != honest || r.Audit.Model != fake.Model ||
		r.Audit.Method != "rerun-seed-match" || r.Audit.GrantID != "grant-bf5599b2d4d33f01" {
		t.Fatalf("POST /audits = %d %s", r.status, r.body)
	}
	// The API is public: it does not show the lab's request or the answer.
	if strings.Contains(r.body, "question") || strings.Contains(r.body, "Paris") {
		t.Errorf("the audit shows the request or the answer: %s", r.body)
	}

	a := h.done(c.TxID)
	if a.Verdict == nil || *a.Verdict != "pass" || a.Similarity == nil || *a.Similarity != 1000 || a.CompletedAt == nil ||
		len(a.Runs) != 1 || !a.Runs[0].Match || a.Runs[0].ResHash != c.Receipt.ResHash || a.SimilarityMetric == nil || *a.SimilarityMetric != "word-levenshtein" ||
		a.State != "posted" || a.TopicSequence == nil || *a.TopicSequence != 1 || a.ModelHash != fake.ModelHash || a.Worker != nil {
		t.Errorf("audit = %+v", a)
	}

	// One run, with the request's own output limit and the registry's
	// reference model.
	requests := h.ref.Requests()
	if len(requests) != 1 {
		t.Fatalf("%d reference runs, want 1", len(requests))
	}
	want := map[string]any{
		"model":       fake.ReferenceModel,
		"messages":    []any{map[string]any{"role": "user", "content": "question <1> & more"}},
		"seed":        float64(1001),
		"temperature": float64(0),
		"max_tokens":  float64(c.Request.MaxTokens),
		"stream":      false,
	}
	if !reflect.DeepEqual(requests[0].Body, want) {
		t.Errorf("reference request = %v\nwant %v", requests[0].Body, want)
	}
	if requests[0].Authorization != "Bearer ref-key" {
		t.Errorf("Authorization = %q", requests[0].Authorization)
	}

	// The message: canonical bytes, the fixture's shape.
	posted := h.ledger.Messages()
	if len(posted) != 1 || posted[0].Payer != fake.Auditor {
		t.Fatalf("posted = %+v", posted)
	}
	wantMessage := `{"method":"rerun-seed-match","provider":"` + honest + `","txId":"` + c.TxID + `","type":"audit.result","v":1,"verdict":"pass"}`
	if string(posted[0].Message) != wantMessage {
		t.Errorf("posted %s\nwant   %s", posted[0].Message, wantMessage)
	}
	sameShapeAsFixture(t, posted[0].Message, "audit.result", "pass.json")

	if got := h.providers(); got[0].Score != 61 || got[0].Passes != 1 || got[0].Fails != 0 || got[0].Delisted || got[0].Delisting != nil {
		t.Errorf("providers = %+v", got[0])
	}
}

// sameShapeAsFixture checks that the bytes are the canonical form of a valid
// message with exactly the fields of the shared fixture.
func sameShapeAsFixture(t *testing.T, posted []byte, msgType, file string) {
	t.Helper()
	message, err := shared.DecodeMessage(posted)
	if err != nil {
		t.Fatalf("the posted bytes are not a valid canonical message: %v", err)
	}
	if message.MessageType() != msgType {
		t.Fatalf("posted a %s", message.MessageType())
	}
	encoded, err := shared.EncodeMessage(message)
	if err != nil || string(encoded) != string(posted) {
		t.Errorf("EncodeMessage = %s, %v; posted %s", encoded, err, posted)
	}
	raw, err := os.ReadFile(filepath.Join("..", "..", "..", "..", "packages", "shared", "fixtures", msgType, "valid", file))
	if err != nil {
		t.Fatal(err)
	}
	var fixture, got map[string]any
	if err := json.Unmarshal(raw, &fixture); err != nil {
		t.Fatal(err)
	}
	if err := json.Unmarshal(posted, &got); err != nil {
		t.Fatal(err)
	}
	keys := func(m map[string]any) []string {
		var out []string
		for k, v := range m {
			out = append(out, k+":"+reflect.TypeOf(v).String())
		}
		slices.Sort(out)
		return out
	}
	if !slices.Equal(keys(got), keys(fixture)) {
		t.Errorf("fields %v, the fixture has %v", keys(got), keys(fixture))
	}
}

func TestFailAfterTwoMismatchesAndDelisting(t *testing.T) {
	h := newHarness(t, options{})
	// Two different wrong answers; the second is the closer one.
	h.ref.Script(func(n int, _ fake.ChatRequest) (int, string) {
		if n%2 == 1 {
			return 200, fake.Content("Lyon is a city in France.")
		}
		return 200, fake.Content("Paris is the capital of Spain.")
	})
	c := h.call(1)
	if r := h.post(c.Body(t)); r.status != http.StatusAccepted {
		t.Fatalf("POST /audits = %d %s", r.status, r.body)
	}
	a := h.done(c.TxID)
	// 6 words, 1 differs: 1000 - 167 = 833 is the better of the two.
	if *a.Verdict != "fail" || len(a.Runs) != 2 || a.Runs[0].Match || a.Runs[1].Match ||
		a.Runs[0].Similarity >= a.Runs[1].Similarity || *a.Similarity != 833 || a.Runs[1].Similarity != 833 {
		t.Errorf("audit = %+v, similarity %d", a, *a.Similarity)
	}
	if n := len(h.ref.Requests()); n != 2 {
		t.Errorf("%d reference runs, want exactly 2", n)
	}
	if got := h.providers(); got[0].Score != 40 || got[0].Fails != 1 || got[0].Delisted {
		t.Errorf("after one fail: %+v", got[0])
	}

	// The second fail delists, with one provider.delisted after its result.
	c2 := h.call(2)
	h.post(c2.Body(t))
	h.done(c2.TxID)
	fake.Eventually(t, "the provider.delisted", func() bool { return len(h.ledger.Messages()) == 3 })
	posted := h.ledger.By(fake.Auditor)
	reason := "score 20 after failed audit " + c2.TxID
	want := []string{
		`{"method":"rerun-seed-match","provider":"` + honest + `","txId":"` + c.TxID + `","type":"audit.result","v":1,"verdict":"fail"}`,
		`{"method":"rerun-seed-match","provider":"` + honest + `","txId":"` + c2.TxID + `","type":"audit.result","v":1,"verdict":"fail"}`,
		`{"provider":"` + honest + `","reason":"` + reason + `","type":"provider.delisted","v":1}`,
	}
	if !slices.Equal(posted, want) {
		t.Errorf("posted %v\nwant   %v", posted, want)
	}
	sameShapeAsFixture(t, []byte(posted[2]), "provider.delisted", "basic.json")
	if len(reason) > 120 {
		t.Errorf("reason has %d characters", len(reason))
	}
	fake.Eventually(t, "the delisting to show as posted", func() bool {
		got := h.providers()[0]
		return got.Delisted && got.Delisting != nil && got.Delisting.Message == service.MessagePosted
	})
	if got := h.providers()[0]; got.Score != 20 || got.Fails != 2 || got.Delisting.Reason != reason {
		t.Errorf("after two fails: %+v", got)
	}

	// Delisted: no further audit is accepted.
	c3 := h.call(3)
	if r := h.post(c3.Body(t)); r.status != 422 || r.Error.Code != "provider_delisted" {
		t.Errorf("POST /audits for a delisted provider = %d %s", r.status, r.body)
	}
}

func TestMismatchThenMatchIsAPass(t *testing.T) {
	h := newHarness(t, options{})
	h.ref.Script(func(n int, _ fake.ChatRequest) (int, string) {
		if n == 1 {
			return 200, fake.Content("Something else entirely.")
		}
		return 200, fake.Content(answer)
	})
	c := h.call(1)
	h.post(c.Body(t))
	a := h.done(c.TxID)
	if *a.Verdict != "pass" || len(a.Runs) != 2 || a.Runs[0].Match || !a.Runs[1].Match || *a.Similarity != 1000 {
		t.Errorf("audit = %+v", a)
	}
	if n := len(h.ref.Requests()); n != 2 {
		t.Errorf("%d reference runs, want 2", n)
	}
	if got := h.providers()[0]; got.Score != 61 || got.Fails != 0 {
		t.Errorf("providers = %+v", got)
	}
}

// The API shows a worker's failed tries; they are never a verdict. The
// failures themselves are tested with the worker.
func TestReferenceFailureShowsAndGivesNoVerdict(t *testing.T) {
	h := newHarness(t, options{})
	h.ref.Script(func(int, fake.ChatRequest) (int, string) { return 500, "boom" })
	c := h.call(1)
	if r := h.post(c.Body(t)); r.status != http.StatusAccepted {
		t.Fatalf("POST /audits = %d %s", r.status, r.body)
	}
	fake.Eventually(t, "three failed tries", func() bool { return h.audit(c.TxID).ReferenceFailures >= 3 })
	a := h.audit(c.TxID)
	if (a.State != store.Accepted && a.State != store.Running) || a.Verdict != nil || a.Message != nil || a.CompletedAt != nil ||
		a.LastError == nil || *a.LastError != "reference: HTTP 500" || len(a.Runs) != 0 {
		t.Errorf("audit = %+v", a)
	}
	if len(h.ledger.Messages()) != 0 {
		t.Error("a message was posted for an audit without a verdict")
	}
	if got := h.providers()[0]; got.Score != 60 || got.Passes != 0 || got.Fails != 0 {
		t.Errorf("the score moved: %+v", got)
	}

	// The reference server comes back: the audit gets its verdict.
	h.ref.Script(func(int, fake.ChatRequest) (int, string) { return 200, fake.Content(answer) })
	if a := h.done(c.TxID); *a.Verdict != "pass" {
		t.Errorf("after recovery: %+v", a)
	}
}

// otherCall builds call n for the second model.
func (h *harness) otherCall(n int) fake.Call {
	c := fake.NewCall(h.t, n, honest, honestAccount, answer)
	c.Request.Model = otherModelName
	c.Receipt.Model, c.Receipt.ModelHash = otherModelName, otherModel
	c.Receipt.ReqHash, _ = shared.ReqHash(c.Request)
	h.indexer.Payment(h.t, c, "matched", fake.Topic)
	return c
}

func (h *harness) models() map[string]service.ModelView {
	h.t.Helper()
	resp, err := http.Get(h.api + "/models")
	if err != nil {
		h.t.Fatal(err)
	}
	defer resp.Body.Close()
	var body struct{ Models []service.ModelView }
	if err := json.NewDecoder(resp.Body).Decode(&body); err != nil || resp.StatusCode != http.StatusOK {
		h.t.Fatalf("GET /models = %d, %v", resp.StatusCode, err)
	}
	out := make(map[string]service.ModelView)
	for _, m := range body.Models {
		out[m.ModelHash] = m
	}
	if len(out) != len(body.Models) {
		h.t.Errorf("GET /models lists a model twice: %+v", body.Models)
	}
	return out
}

// A model nobody serves is how an operator sees why audits stay accepted.
func TestModelsAndTheStatesOfAnAudit(t *testing.T) {
	h := newHarness(t, options{})
	release := make(chan struct{})
	h.ref.Script(func(int, fake.ChatRequest) (int, string) {
		<-release
		return 200, fake.Content(answer)
	})
	// Before anything: both registered models, the main one with its worker.
	fake.Eventually(t, "the worker's heartbeat", func() bool { return h.models()[fake.ModelHash].WorkerLastSeenAt != nil })
	got := h.models()
	if len(got) != 2 || got[fake.ModelHash].Name != fake.Model || got[fake.ModelHash].Workers != 1 || got[fake.ModelHash].WaitingJobs != 0 {
		t.Errorf("models = %+v", got)
	}
	if m := got[otherModel]; m.Name != otherModelName || m.WaitingJobs != 0 || m.OldestWaitingSeconds != nil || m.WorkerLastSeenAt != nil || m.Workers != 0 {
		t.Errorf("the model nobody serves = %+v", m)
	}

	// Two audits of the model nobody serves, three of the served one.
	unserved := []fake.Call{h.otherCall(101), h.otherCall(102)}
	for _, c := range unserved {
		if r := h.post(c.Body(t)); r.status != http.StatusAccepted || r.Audit.State != store.Accepted || r.Audit.ModelHash != otherModel {
			t.Fatalf("POST /audits = %d %s", r.status, r.body)
		}
	}
	served := []fake.Call{h.call(1), h.call(2), h.call(3)}
	for _, c := range served {
		h.post(c.Body(t))
	}

	// The worker has the first and is held up in the model: running.
	fake.Eventually(t, "the first audit to run", func() bool { return h.audit(served[0].TxID).State == store.Running })
	running := h.audit(served[0].TxID)
	if running.Worker == nil || *running.Worker != "w1" || running.Verdict != nil || running.Message != nil || running.TopicSequence != nil {
		t.Errorf("a running audit = %+v", running)
	}
	if waiting := h.audit(served[1].TxID); waiting.State != store.Accepted || waiting.Worker != nil {
		t.Errorf("a waiting audit = %+v", waiting)
	}
	time.Sleep(1100 * time.Millisecond)
	got = h.models()
	if m := got[fake.ModelHash]; m.WaitingJobs != 2 || m.RunningJobs != 1 || m.OldestWaitingSeconds == nil || *m.OldestWaitingSeconds < 1 {
		t.Errorf("the served model = %+v", m)
	}
	if m := got[otherModel]; m.WaitingJobs != 2 || m.RunningJobs != 0 || m.OldestWaitingSeconds == nil || *m.OldestWaitingSeconds < 1 ||
		m.WorkerLastSeenAt != nil || m.Workers != 0 {
		t.Errorf("the model nobody serves = %+v", m)
	}

	// The served model's audits go through; the others stay accepted.
	close(release)
	for i, c := range served {
		a := h.done(c.TxID)
		if a.State != store.Posted || *a.Verdict != "pass" || *a.Message != service.MessagePosted ||
			a.TopicSequence == nil || *a.TopicSequence != int64(i+1) || a.Worker != nil {
			t.Errorf("a posted audit = %+v", a)
		}
	}
	for _, c := range unserved {
		if a := h.audit(c.TxID); a.State != store.Accepted || a.Verdict != nil || a.ReferenceFailures != 0 {
			t.Errorf("an audit of the model nobody serves = %+v", a)
		}
	}
	if m := h.models()[fake.ModelHash]; m.WaitingJobs != 0 || m.RunningJobs != 0 || m.OldestWaitingSeconds != nil {
		t.Errorf("the served model when its queue is empty = %+v", m)
	}

	// A worker for the other model starts: its audits go through too.
	h.worker("w2", map[string]string{otherModel: "other-reference"})
	for _, c := range unserved {
		if a := h.done(c.TxID); *a.Verdict != "pass" {
			t.Errorf("audit = %+v", a)
		}
	}
	if m := h.models()[otherModel]; m.WaitingJobs != 0 || m.WorkerLastSeenAt == nil || m.Workers != 1 {
		t.Errorf("the other model with its worker = %+v", m)
	}
	// It ran on the reference under the worker's own name for the model.
	requests := h.ref.Requests()
	if last := requests[len(requests)-1]; last.Body["model"] != "other-reference" {
		t.Errorf("the other model's run asked for %v", last.Body["model"])
	}
}

// Between the verdict and its posting an audit is "settled".
func TestSettledBeforePosted(t *testing.T) {
	h := newHarness(t, options{})
	h.ref.Script(func(int, fake.ChatRequest) (int, string) { return 200, fake.Content(answer) })
	h.ledger.Fail(fake.ErrNetwork)
	c := h.call(1)
	h.post(c.Body(t))
	fake.Eventually(t, "the verdict", func() bool { return h.audit(c.TxID).State == store.Settled })
	a := h.audit(c.TxID)
	if *a.Verdict != "pass" || a.Message == nil || *a.Message != service.MessageQueued || a.TopicSequence != nil || a.CompletedAt == nil {
		t.Errorf("a settled audit = %+v", a)
	}
	if got := h.providers()[0]; got.Score != 61 {
		t.Errorf("the score waits for the posting: %+v", got)
	}
}

func TestRunsDoNotOverlapAndKeepTheOrder(t *testing.T) {
	h := newHarness(t, options{})
	h.ref.Script(func(int, fake.ChatRequest) (int, string) { return 200, fake.Content(answer) })
	var calls []fake.Call
	for n := 1; n <= 6; n++ {
		c := h.call(n)
		calls = append(calls, c)
		if r := h.post(c.Body(t)); r.status != http.StatusAccepted {
			t.Fatalf("POST /audits = %d %s", r.status, r.body)
		}
	}
	for _, c := range calls {
		h.done(c.TxID)
	}
	if h.ref.Overlap() != 1 {
		t.Errorf("%d reference runs at once", h.ref.Overlap())
	}
	requests := h.ref.Requests()
	posted := h.ledger.By(fake.Auditor)
	if len(requests) != 6 || len(posted) != 6 {
		t.Fatalf("%d runs, %d messages", len(requests), len(posted))
	}
	for i, c := range calls {
		if requests[i].Body["seed"] != float64(c.Request.Seed) || requests[i].Body["max_tokens"] != float64(c.Request.MaxTokens) {
			t.Errorf("run %d: seed %v, max_tokens %v", i, requests[i].Body["seed"], requests[i].Body["max_tokens"])
		}
		if !strings.Contains(posted[i], c.TxID) {
			t.Errorf("message %d is not for %s: %s", i, c.TxID, posted[i])
		}
	}
	if got := h.providers()[0]; got.Score != 66 || got.Passes != 6 {
		t.Errorf("providers = %+v", got)
	}
}

func TestRepeatOfATxIDIsTheSameAudit(t *testing.T) {
	h := newHarness(t, options{})
	h.ref.Script(func(int, fake.ChatRequest) (int, string) { return 200, fake.Content(answer) })
	c := h.call(1)
	// The same payment with leading zeros in the seconds.
	padded := strings.Replace(c.TxID, "-1796402001-", "-0001796402001-", 1)
	if padded == c.TxID {
		t.Fatal("the test's transaction ID changed shape")
	}
	body := strings.Replace(c.Body(t), c.TxID, padded, 1)

	first := h.post(body)
	if first.status != http.StatusAccepted || first.Audit.TxID != c.TxID {
		t.Fatalf("POST /audits = %d %s", first.status, first.body)
	}
	// The indexer is asked for the ID without the zeros.
	if asked := h.indexer.Asked(); !slices.Equal(asked, []string{"/payments/" + c.TxID}) {
		t.Errorf("the indexer was asked %v", asked)
	}
	h.done(c.TxID)

	for _, repeat := range []string{body, c.Body(t)} {
		r := h.post(repeat)
		if r.status != http.StatusOK || r.Audit.TxID != c.TxID || r.Audit.State != store.Posted || *r.Audit.Verdict != "pass" ||
			!r.Audit.AcceptedAt.Equal(first.Audit.AcceptedAt) {
			t.Errorf("repeat = %d %s", r.status, r.body)
		}
	}
	// Both forms find it.
	if a := h.audit(padded); a.TxID != c.TxID {
		t.Errorf("GET with leading zeros = %+v", a)
	}
	// Nothing new: one indexer call, one run, one message, one pass, and the
	// message carries the indexer's form of the ID.
	if len(h.indexer.Asked()) != 1 || len(h.ref.Requests()) != 1 {
		t.Errorf("%d indexer calls, %d runs", len(h.indexer.Asked()), len(h.ref.Requests()))
	}
	posted := h.ledger.By(fake.Auditor)
	if len(posted) != 1 || !strings.Contains(posted[0], `"txId":"`+c.TxID+`"`) {
		t.Errorf("posted = %v", posted)
	}
	if got := h.providers()[0]; got.Score != 61 || got.Passes != 1 {
		t.Errorf("providers = %+v", got)
	}
}

func TestHealthz(t *testing.T) {
	h := newHarness(t, options{})
	resp, err := http.Get(h.api + "/healthz")
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	var body map[string]any
	json.NewDecoder(resp.Body).Decode(&body)
	want := map[string]any{"status": "ok", "unsettledAudits": float64(0), "unpostedMessages": float64(0)}
	if resp.StatusCode != http.StatusOK || !reflect.DeepEqual(body, want) {
		t.Errorf("GET /healthz = %d %v", resp.StatusCode, body)
	}
}
