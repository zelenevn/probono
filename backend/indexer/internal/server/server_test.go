package server

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/zelenevn/probono/backend/indexer/internal/payment"
	"github.com/zelenevn/probono/backend/indexer/internal/receipt"
	"github.com/zelenevn/probono/backend/indexer/internal/store"
)

const (
	usdc  = "0.0.429274"
	topic = "0.0.11730527"
)

type fakeStore struct {
	payments []store.PaymentRow
	receipts []store.ReceiptRow
	err      error
	view     store.View
	limit    int
}

func (f *fakeStore) Payments(_ context.Context, v store.View, limit int) ([]store.PaymentRow, error) {
	f.view, f.limit = v, limit
	return f.payments, f.err
}

func (f *fakeStore) Receipts(_ context.Context, v store.View, limit int) ([]store.ReceiptRow, error) {
	f.view, f.limit = v, limit
	return f.receipts, f.err
}

var testConfig = Config{
	Asset: usdc, Symbol: "USDC", Decimals: 6,
	ReceiptTopic: topic, ReceiptWindow: 5 * time.Minute, MirrorLag: 30 * time.Second,
	CORSOrigins: []string{"*"},
}

func newServer(s *fakeStore, indexedAt time.Time, origins ...string) http.Handler {
	cfg := testConfig
	if len(origins) > 0 {
		cfg.CORSOrigins = origins
	}
	return New(cfg, s, func() time.Time { return indexedAt }, slog.New(slog.NewTextHandler(io.Discard, nil))).Handler()
}

func get(t *testing.T, h http.Handler, method, target string, header ...string) *httptest.ResponseRecorder {
	t.Helper()
	req := httptest.NewRequest(method, target, nil)
	for i := 0; i+1 < len(header); i += 2 {
		req.Header.Set(header[i], header[i+1])
	}
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	return rec
}

var indexedAt = time.Date(2026, 12, 4, 18, 30, 0, 500_000_000, time.UTC)

func TestPayments(t *testing.T) {
	paid := payment.Payment{
		TxID:      "0.0.7162784-1796375119-497923059",
		Consensus: 1796375125509209325,
		Payer:     "0.0.11719024",
		Payee:     "0.0.11718303",
		Asset:     usdc,
		Amount:    10000,
	}
	unmatched := paid
	unmatched.TxID = "0.0.7162784-1796375000-000000001"
	s := &fakeStore{payments: []store.PaymentRow{
		{Payment: paid, Status: store.Matched, Receipt: &store.ReceiptRef{Sequence: 12, Consensus: 1796375129000000001, PostedBy: "0.0.11718303"}},
		{Payment: unmatched, Status: store.Unmatched},
	}}

	rec := get(t, newServer(s, indexedAt), http.MethodGet, "/payments")

	if rec.Code != http.StatusOK || rec.Header().Get("Content-Type") != "application/json" ||
		rec.Header().Get("X-Content-Type-Options") != "nosniff" {
		t.Fatalf("status %d, headers %v", rec.Code, rec.Header())
	}
	want := store.View{Asset: usdc, Topic: topic, Window: 5 * time.Minute, Lag: 30 * time.Second}
	if s.view != want || s.limit != defaultLimit {
		t.Errorf("store asked for %+v, limit %d", s.view, s.limit)
	}
	const body = `{"payments":[` +
		`{"txId":"0.0.7162784-1796375119-497923059","consensusTimestamp":"1796375125.509209325",` +
		`"settledAt":"2026-12-04T09:05:25.509209325Z","payer":"0.0.11719024","payee":"0.0.11718303","asset":"0.0.429274",` +
		`"amount":{"value":"10000","decimals":6,"symbol":"USDC"},"status":"matched",` +
		`"receipt":{"sequence":12,"consensusTimestamp":"1796375129.000000001","postedBy":"0.0.11718303"}},` +
		`{"txId":"0.0.7162784-1796375000-000000001","consensusTimestamp":"1796375125.509209325",` +
		`"settledAt":"2026-12-04T09:05:25.509209325Z","payer":"0.0.11719024","payee":"0.0.11718303","asset":"0.0.429274",` +
		`"amount":{"value":"10000","decimals":6,"symbol":"USDC"},"status":"unmatched","receipt":null}],` +
		`"receiptTopic":"0.0.11730527","receiptWindowSeconds":300,"indexedAt":"2026-12-04T18:30:00.5Z"}`
	if got := strings.TrimSpace(rec.Body.String()); got != body {
		t.Errorf("body:\n got %s\nwant %s", got, body)
	}
}

func TestPaymentsBeforeTheFirstPass(t *testing.T) {
	rec := get(t, newServer(&fakeStore{}, time.Time{}), http.MethodGet, "/payments")

	const body = `{"payments":[],"receiptTopic":"0.0.11730527","receiptWindowSeconds":300,"indexedAt":null}`
	if got := strings.TrimSpace(rec.Body.String()); got != body {
		t.Errorf("body = %s", got)
	}
}

func TestReceipts(t *testing.T) {
	message := `{"amount":"10000","model":"<b>&</b>` + "\u2028" + `"}`
	valid := receipt.Receipt{
		Topic: topic, Sequence: 12, Consensus: 1796375129000000001, PostedBy: "0.0.11718303",
		TxID: "0.0.7162784-1796375119-497923059", Amount: "10000", Message: []byte(message),
	}
	junk := valid
	junk.Sequence, junk.PostedBy = 11, "0.0.6666"
	s := &fakeStore{receipts: []store.ReceiptRow{
		{Receipt: valid},
		{Receipt: junk, Reason: store.NotFromPayee},
	}}

	rec := get(t, newServer(s, indexedAt), http.MethodGet, "/receipts?limit=2")

	if rec.Code != http.StatusOK || s.limit != 2 {
		t.Fatalf("status %d, store limit %d", rec.Code, s.limit)
	}
	var got struct {
		Receipts []struct {
			Sequence           int64           `json:"sequence"`
			ConsensusTimestamp string          `json:"consensusTimestamp"`
			PostedAt           string          `json:"postedAt"`
			PostedBy           string          `json:"postedBy"`
			TxID               string          `json:"txId"`
			Amount             string          `json:"amount"`
			State              string          `json:"state"`
			Reason             *string         `json:"reason"`
			Message            json.RawMessage `json:"message"`
		} `json:"receipts"`
		ReceiptTopic         string  `json:"receiptTopic"`
		ReceiptWindowSeconds int64   `json:"receiptWindowSeconds"`
		IndexedAt            *string `json:"indexedAt"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &got); err != nil {
		t.Fatal(err)
	}
	if len(got.Receipts) != 2 || got.ReceiptTopic != topic || got.ReceiptWindowSeconds != 300 ||
		got.IndexedAt == nil || *got.IndexedAt != "2026-12-04T18:30:00.5Z" {
		t.Fatalf("body = %s", rec.Body.String())
	}
	first, second := got.Receipts[0], got.Receipts[1]
	if first.Sequence != 12 || first.ConsensusTimestamp != "1796375129.000000001" ||
		first.PostedAt != "2026-12-04T09:05:29.000000001Z" || first.PostedBy != "0.0.11718303" ||
		first.TxID != valid.TxID || first.Amount != "10000" || first.State != "valid" || first.Reason != nil {
		t.Errorf("first receipt = %+v", first)
	}
	// The message goes out byte for byte as it was posted.
	if string(first.Message) != message {
		t.Errorf("message = %s, want %s", first.Message, message)
	}
	if second.State != "invalid" || second.Reason == nil || *second.Reason != "not_from_payee" || second.PostedBy != "0.0.6666" {
		t.Errorf("second receipt = %+v", second)
	}
	// Text anyone can post is not left for a browser to read as HTML.
	if rec.Header().Get("Content-Type") != "application/json" || rec.Header().Get("X-Content-Type-Options") != "nosniff" {
		t.Errorf("headers = %v", rec.Header())
	}
}

func TestLimit(t *testing.T) {
	s := &fakeStore{}
	h := newServer(s, time.Time{})

	for _, path := range []string{"/payments", "/receipts"} {
		if rec := get(t, h, http.MethodGet, path+"?limit=7"); rec.Code != http.StatusOK || s.limit != 7 {
			t.Errorf("%s?limit=7: status %d, store limit %d", path, rec.Code, s.limit)
		}
		for _, raw := range []string{"0", "-1", "1001", "ten", "1.5"} {
			rec := get(t, h, http.MethodGet, path+"?limit="+raw)
			var body errorBody
			if err := json.Unmarshal(rec.Body.Bytes(), &body); err != nil {
				t.Fatalf("%s?limit=%s: %v", path, raw, err)
			}
			if rec.Code != http.StatusBadRequest || body.Error.Code != "invalid_limit" {
				t.Errorf("%s?limit=%s: status %d, code %q", path, raw, rec.Code, body.Error.Code)
			}
		}
	}
}

func TestWhenTheStoreFails(t *testing.T) {
	s := &fakeStore{err: errors.New("store: connection refused to db.internal")}
	h := newServer(s, time.Time{})

	for _, path := range []string{"/payments", "/receipts"} {
		rec := get(t, h, http.MethodGet, path)
		if rec.Code != http.StatusServiceUnavailable {
			t.Errorf("%s: status = %d", path, rec.Code)
		}
		// The store's error stays in the log.
		if strings.Contains(rec.Body.String(), "db.internal") {
			t.Errorf("%s: body leaks the store error: %s", path, rec.Body.String())
		}
	}
}

func TestRouting(t *testing.T) {
	h := newServer(&fakeStore{}, time.Time{})

	if rec := get(t, h, http.MethodGet, "/healthz"); rec.Code != http.StatusOK || rec.Body.String() != "ok\n" {
		t.Errorf("/healthz: status %d, body %q", rec.Code, rec.Body.String())
	}
	for _, path := range []string{"/payments", "/receipts"} {
		if rec := get(t, h, http.MethodPost, path); rec.Code != http.StatusMethodNotAllowed || rec.Header().Get("Allow") != http.MethodGet {
			t.Errorf("POST %s: status %d, Allow %q", path, rec.Code, rec.Header().Get("Allow"))
		}
	}
	if rec := get(t, h, http.MethodGet, "/grants"); rec.Code != http.StatusNotFound {
		t.Errorf("GET /grants: status %d", rec.Code)
	}
}

func TestCORS(t *testing.T) {
	const app, stranger = "https://app.example.com", "https://evil.example.com"
	open := newServer(&fakeStore{}, time.Time{})
	listed := newServer(&fakeStore{}, time.Time{}, app, "http://localhost:5173")

	tests := []struct {
		name      string
		h         http.Handler
		origin    string
		wantAllow string
		wantVary  string
	}{
		{"any origin", open, stranger, "*", ""},
		{"any origin, no Origin header", open, "", "", ""},
		{"a listed origin", listed, app, app, "Origin"},
		{"an origin that is not listed", listed, stranger, "", "Origin"},
	}
	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			var header []string
			if test.origin != "" {
				header = []string{"Origin", test.origin}
			}
			rec := get(t, test.h, http.MethodGet, "/receipts", header...)
			if rec.Code != http.StatusOK {
				t.Fatalf("status = %d", rec.Code)
			}
			if got := rec.Header().Get("Access-Control-Allow-Origin"); got != test.wantAllow {
				t.Errorf("Access-Control-Allow-Origin = %q, want %q", got, test.wantAllow)
			}
			if got := rec.Header().Get("Vary"); got != test.wantVary {
				t.Errorf("Vary = %q, want %q", got, test.wantVary)
			}
		})
	}

	rec := get(t, listed, http.MethodOptions, "/payments", "Origin", app, "Access-Control-Request-Method", "GET")
	if rec.Code != http.StatusNoContent || rec.Header().Get("Access-Control-Allow-Origin") != app ||
		rec.Header().Get("Access-Control-Allow-Methods") != http.MethodGet {
		t.Errorf("preflight: status %d, headers %v", rec.Code, rec.Header())
	}
}
