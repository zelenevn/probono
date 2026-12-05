// Package fake holds the stand-ins the tests run the auditor against: a
// Hedera ledger with its Mirror Node, an indexer and a reference model
// server. Nothing outside the tests imports it.
package fake

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/zelenevn/probono/backend/auditor/internal/outbox"
	"github.com/zelenevn/probono/packages/shared"
)

// The accounts, the topic and the model the fakes agree on.
const (
	Auditor        = "0.0.5005"
	Topic          = "0.0.7007"
	Model          = "llama3.2:3b"
	ReferenceModel = "reference-llama"
	ModelHash      = "abababababababababababababababababababababababababababababababab"
)

// Posted is one message on the fake topic.
type Posted struct {
	Payer   string
	Message []byte
}

// Ledger is a topic that takes every submission, unless told otherwise. It
// implements outbox.Ledger and serves the topic as a Mirror Node would.
type Ledger struct {
	mu     sync.Mutex
	nextID int
	seen   map[string]uint64 // attempt ID -> sequence number
	topic  []Posted
	// SubmitErr, when set, is what Submit returns; with Lands the message
	// reaches the topic all the same.
	SubmitErr error
	Lands     bool
}

func NewLedger() *Ledger {
	return &Ledger{seen: make(map[string]uint64)}
}

func (l *Ledger) NewAttempt() (string, time.Time) {
	l.mu.Lock()
	defer l.mu.Unlock()
	l.nextID++
	now := time.Now()
	return fmt.Sprintf("%s@%d.%d", Auditor, now.Unix(), l.nextID), now
}

func (l *Ledger) Submit(_ context.Context, id string, message []byte) (uint64, error) {
	l.mu.Lock()
	defer l.mu.Unlock()
	if l.SubmitErr != nil && !l.Lands {
		return 0, l.SubmitErr
	}
	// The network takes one transaction ID once.
	if _, posted := l.seen[id]; !posted {
		l.topic = append(l.topic, Posted{Payer: Auditor, Message: append([]byte(nil), message...)})
		l.seen[id] = uint64(len(l.topic))
	}
	if l.SubmitErr != nil {
		return 0, l.SubmitErr
	}
	return l.seen[id], nil
}

func (l *Ledger) Lookup(_ context.Context, id string) (outbox.State, uint64, error) {
	l.mu.Lock()
	defer l.mu.Unlock()
	if sequence, posted := l.seen[id]; posted {
		return outbox.Posted, sequence, nil
	}
	return outbox.Unknown, 0, nil
}

// Fail makes every Submit fail from now on; Fail(nil) heals the network.
func (l *Ledger) Fail(err error) {
	l.mu.Lock()
	defer l.mu.Unlock()
	l.SubmitErr = err
}

// Post puts a message on the topic as some account, the way anyone can.
func (l *Ledger) Post(payer string, message []byte) {
	l.mu.Lock()
	defer l.mu.Unlock()
	l.topic = append(l.topic, Posted{Payer: payer, Message: message})
}

// Messages is the topic, in order.
func (l *Ledger) Messages() []Posted {
	l.mu.Lock()
	defer l.mu.Unlock()
	return append([]Posted(nil), l.topic...)
}

// By lists the messages the auditor's account posted, as text.
func (l *Ledger) By(payer string) []string {
	var out []string
	for _, m := range l.Messages() {
		if m.Payer == payer {
			out = append(out, string(m.Message))
		}
	}
	return out
}

// Mirror serves GET /api/v1/topics/<Topic>/messages in one page, and answers
// 503 to everything while down.
func (l *Ledger) Mirror(t testing.TB, down *bool) string {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if down != nil && *down {
			w.WriteHeader(http.StatusServiceUnavailable)
			return
		}
		if r.URL.Path != "/api/v1/topics/"+Topic+"/messages" {
			http.NotFound(w, r)
			return
		}
		entries := []map[string]any{}
		for i, m := range l.Messages() {
			entries = append(entries, map[string]any{
				"sequence_number":     i + 1,
				"consensus_timestamp": fmt.Sprintf("1796400000.%09d", i+1),
				"payer_account_id":    m.Payer,
				"message":             base64.StdEncoding.EncodeToString(m.Message),
				"topic_id":            Topic,
			})
		}
		json.NewEncoder(w).Encode(map[string]any{"messages": entries, "links": map[string]any{"next": nil}})
	}))
	t.Cleanup(srv.Close)
	return srv.URL
}

// Call is one paid inference call with its honest receipt.
type Call struct {
	TxID     string
	Request  shared.InferenceRequest
	Response string
	Receipt  shared.UsageReceipt
	Payee    string
}

// NewCall builds call number n to a provider: the request, the answer the
// provider gave and the receipt it posted for them.
func NewCall(t testing.TB, n int, provider, payee, response string) Call {
	t.Helper()
	c := Call{
		TxID: fmt.Sprintf("0.0.9001-1796402%03d-%09d", n, n),
		Request: shared.InferenceRequest{
			Model: Model, Template: "chatml",
			Messages: []shared.ChatMessage{{Role: "user", Content: fmt.Sprintf("question <%d> & more", n)}},
			Seed:     int64(1000 + n), Temperature: 0, MaxTokens: int64(64 + n),
		},
		Response: response,
		Payee:    payee,
	}
	reqHash, err := shared.ReqHash(c.Request)
	if err != nil {
		t.Fatal(err)
	}
	c.Receipt = shared.UsageReceipt{
		V: 1, Type: "usage.receipt", Provider: provider, TxID: c.TxID, Model: Model, ModelHash: ModelHash,
		Seed: c.Request.Seed, TokensIn: 12, TokensOut: 34, Amount: "10000",
		ReqHash: reqHash, ResHash: shared.ResHash(response),
	}
	return c
}

// Body is the POST /audits body for the call.
func (c Call) Body(t testing.TB) string {
	t.Helper()
	raw, err := json.Marshal(map[string]any{"txId": c.TxID, "request": c.Request, "response": c.Response})
	if err != nil {
		t.Fatal(err)
	}
	return string(raw)
}

// Answer is what the fake indexer says about one payment.
type Answer struct {
	Status int
	Body   string
}

// Indexer answers GET /payments/{txId} from a table; a payment it does not
// have is a 404 payment_not_found.
type Indexer struct {
	mu      sync.Mutex
	answers map[string]Answer
	asked   []string
	URL     string
}

func NewIndexer(t testing.TB) *Indexer {
	i := &Indexer{answers: make(map[string]Answer)}
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		txID, ok := strings.CutPrefix(r.URL.Path, "/payments/")
		i.mu.Lock()
		i.asked = append(i.asked, r.URL.Path)
		answer, known := i.answers[txID]
		i.mu.Unlock()
		if !ok || !known {
			w.WriteHeader(http.StatusNotFound)
			io.WriteString(w, `{"error":{"code":"payment_not_found","message":"no such payment"}}`)
			return
		}
		w.WriteHeader(answer.Status)
		io.WriteString(w, answer.Body)
	}))
	t.Cleanup(srv.Close)
	i.URL = srv.URL
	return i
}

// Set fixes the answer for a payment.
func (i *Indexer) Set(txID string, status int, body string) {
	i.mu.Lock()
	defer i.mu.Unlock()
	i.answers[txID] = Answer{Status: status, Body: body}
}

// Payment sets a 200 answer: the payment in the given state, with the call's
// receipt when matched.
func (i *Indexer) Payment(t testing.TB, c Call, status, topic string) {
	t.Helper()
	var receipt any
	if status == "matched" {
		receipt = c.Receipt
	}
	raw, err := json.Marshal(map[string]any{
		"payment": map[string]any{
			"id": 3, "txId": c.TxID, "grantId": "grant-bf5599b2d4d33f01", "payer": "0.0.11728969", "payee": c.Payee,
			"status": status, "amount": map[string]any{"value": c.Receipt.Amount, "decimals": 6, "symbol": "USDC"},
		},
		"receiptMessage": receipt, "receiptTopic": topic, "receiptWindowSeconds": 300,
		"indexedAt": "2026-12-05T10:00:00Z",
	})
	if err != nil {
		t.Fatal(err)
	}
	i.Set(c.TxID, http.StatusOK, string(raw))
}

// Asked lists the paths requested so far.
func (i *Indexer) Asked() []string {
	i.mu.Lock()
	defer i.mu.Unlock()
	return append([]string(nil), i.asked...)
}

// ChatRequest is what the reference server was sent.
type ChatRequest struct {
	Authorization string
	Body          map[string]any
}

// Reference is an OpenAI-compatible server whose answers the test scripts.
type Reference struct {
	mu       sync.Mutex
	requests []ChatRequest
	inFlight int
	// MaxInFlight is the most requests it ever served at once.
	MaxInFlight int
	// Answer gives the status and the raw body for request number n, from 1.
	Answer func(n int, request ChatRequest) (status int, body string)
	URL    string
}

// Content is a well-formed chat completion with the given answer text.
func Content(text string) string {
	raw, _ := json.Marshal(map[string]any{
		"choices": []any{map[string]any{"index": 0, "message": map[string]any{"role": "assistant", "content": text}}},
	})
	return string(raw)
}

func NewReference(t testing.TB) *Reference {
	ref := &Reference{}
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		request := ChatRequest{Authorization: r.Header.Get("Authorization")}
		if r.Method != http.MethodPost || r.URL.Path != "/v1/chat/completions" || json.NewDecoder(r.Body).Decode(&request.Body) != nil {
			http.Error(w, "not a chat completion request", http.StatusBadRequest)
			return
		}
		ref.mu.Lock()
		ref.requests = append(ref.requests, request)
		n := len(ref.requests)
		ref.inFlight++
		ref.MaxInFlight = max(ref.MaxInFlight, ref.inFlight)
		answer := ref.Answer
		ref.mu.Unlock()
		// Long enough for a second run to overlap, if runs could.
		time.Sleep(5 * time.Millisecond)
		status, body := http.StatusInternalServerError, "no answer scripted"
		if answer != nil {
			status, body = answer(n, request)
		}
		ref.mu.Lock()
		ref.inFlight--
		ref.mu.Unlock()
		w.WriteHeader(status)
		io.WriteString(w, body)
	}))
	t.Cleanup(srv.Close)
	ref.URL = srv.URL + "/v1"
	return ref
}

// Script replaces the answers.
func (r *Reference) Script(answer func(n int, request ChatRequest) (int, string)) {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.Answer = answer
}

// Requests lists what was asked so far.
func (r *Reference) Requests() []ChatRequest {
	r.mu.Lock()
	defer r.mu.Unlock()
	return append([]ChatRequest(nil), r.requests...)
}

// Overlap is the most requests served at once.
func (r *Reference) Overlap() int {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.MaxInFlight
}

// Eventually polls until ok or five seconds pass.
func Eventually(t testing.TB, what string, ok func() bool) {
	t.Helper()
	deadline := time.Now().Add(5 * time.Second)
	for !ok() {
		if time.Now().After(deadline) {
			t.Fatalf("timed out waiting for %s", what)
		}
		time.Sleep(2 * time.Millisecond)
	}
}

// ErrNetwork is a submission that did not get through.
var ErrNetwork = errors.New("fake: the network is down")

// Database returns the URL of an empty schema in the database named by
// AUDITOR_TEST_DATABASE_URL, and skips the test when it is not set:
//
//	docker compose up -d postgres
//	AUDITOR_TEST_DATABASE_URL=postgres://auditor:auditor@127.0.0.1:5432/auditor go test ./...
//
// Each test gets its own schema, so tests do not see each other's rows and
// leave nothing behind.
func Database(t testing.TB) string {
	t.Helper()
	databaseURL := os.Getenv("AUDITOR_TEST_DATABASE_URL")
	if databaseURL == "" {
		t.Skip("AUDITOR_TEST_DATABASE_URL is not set")
	}
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	l := schemas.Add(1)
	schemaName := fmt.Sprintf("auditor_test_%d_%d_%d", os.Getpid(), time.Now().UnixNano(), l)
	admin, err := pgx.Connect(ctx, databaseURL)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := admin.Exec(ctx, "CREATE SCHEMA "+schemaName); err != nil {
		t.Fatal(err)
	}
	admin.Close(ctx)
	// Registered first, so it runs after the test has closed its own pools.
	t.Cleanup(func() {
		cleanup, cancel := context.WithTimeout(context.Background(), 30*time.Second)
		defer cancel()
		admin, err := pgx.Connect(cleanup, databaseURL)
		if err != nil {
			return
		}
		admin.Exec(cleanup, "DROP SCHEMA "+schemaName+" CASCADE")
		admin.Close(cleanup)
	})

	u, err := url.Parse(databaseURL)
	if err != nil {
		t.Fatal(err)
	}
	query := u.Query()
	query.Set("search_path", schemaName)
	u.RawQuery = query.Encode()
	return u.String()
}

var schemas atomic.Int64
