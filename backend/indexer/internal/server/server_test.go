package server

import (
	"cmp"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/zelenevn/probono/backend/indexer/internal/grant"
	"github.com/zelenevn/probono/backend/indexer/internal/payment"
	"github.com/zelenevn/probono/backend/indexer/internal/receipt"
	"github.com/zelenevn/probono/backend/indexer/internal/store"
)

const (
	usdc        = "0.0.429274"
	topic       = "0.0.11730527"
	feed        = "0.0.11726411"
	operator    = "0.0.11700642"
	facilitator = "0.0.7162784"
)

type fakeStore struct {
	payments []store.PaymentRow
	receipts []store.ReceiptRow
	grants   []store.GrantRow
	err      error
	// paymentsErr fails Payments alone, so a grant can be found first.
	paymentsErr error
	view        store.View
	// paymentsAsked says whether the server asked for payments;
	// paymentsGrantID is the grant it asked them of, "" for every grant's.
	paymentsAsked   bool
	paymentsGrantID string
	// messages are the messages of the receipts that matched payments, by
	// transaction ID; paymentTxID is the payment the server looked up.
	messages    map[string]string
	paymentTxID string
	// grantView is what the server asked grants about; grantID the grant it
	// asked for.
	grantView store.GrantView
	grantID   string
	// page is what the server asked for; limit its page size.
	page  store.Page
	limit int
}

// The lists return at most the asked number of rows, as the store does.
func (f *fakeStore) Payments(_ context.Context, v store.View, page store.Page, grantID string) ([]store.PaymentRow, error) {
	f.view, f.page, f.limit = v, page, page.Limit-1
	f.paymentsAsked, f.paymentsGrantID = true, grantID
	return f.payments[:min(len(f.payments), page.Limit)], cmp.Or(f.err, f.paymentsErr)
}

func (f *fakeStore) Payment(_ context.Context, v store.View, txID string) (store.PaymentReceipt, bool, error) {
	f.view, f.paymentTxID = v, txID
	if err := cmp.Or(f.err, f.paymentsErr); err != nil {
		return store.PaymentReceipt{}, false, err
	}
	for _, p := range f.payments {
		if p.TxID == txID {
			found := store.PaymentReceipt{PaymentRow: p}
			if message, ok := f.messages[txID]; ok {
				found.Message = []byte(message)
			}
			return found, true, nil
		}
	}
	return store.PaymentReceipt{}, false, nil
}

func (f *fakeStore) Receipts(_ context.Context, v store.View, page store.Page) ([]store.ReceiptRow, error) {
	f.view, f.page, f.limit = v, page, page.Limit-1
	return f.receipts[:min(len(f.receipts), page.Limit)], f.err
}

func (f *fakeStore) Grants(_ context.Context, v store.GrantView, page store.Page) ([]store.GrantRow, error) {
	f.grantView, f.page, f.limit = v, page, page.Limit-1
	return f.grants[:min(len(f.grants), page.Limit)], f.err
}

func (f *fakeStore) Grant(_ context.Context, v store.GrantView, grantID string) (store.GrantRow, bool, error) {
	f.grantView, f.grantID = v, grantID
	if f.err != nil {
		return store.GrantRow{}, false, f.err
	}
	for _, g := range f.grants {
		if g.GrantID == grantID {
			return g, true, nil
		}
	}
	return store.GrantRow{}, false, nil
}

var testConfig = Config{
	Asset: usdc, Symbol: "USDC", Decimals: 6,
	ReceiptTopic: topic, ReceiptWindow: 5 * time.Minute, MirrorLag: 30 * time.Second,
	RequestFeed: feed, Operator: operator, Facilitator: facilitator,
	CORSOrigins: []string{"*"},
}

// testView is the view testConfig gives the store for payments and receipts:
// which transfers are payments depends on the grants and the facilitator,
// and so does whether a receipt is valid.
var testView = store.View{
	Asset: usdc, Topic: topic, Window: 5 * time.Minute, Lag: 30 * time.Second,
	Feed: feed, Operator: operator, Facilitator: facilitator,
}

func newAPI(s *fakeStore, indexedAt time.Time, origins ...string) *Server {
	cfg := testConfig
	if len(origins) > 0 {
		cfg.CORSOrigins = origins
	}
	return New(cfg, s, func() time.Time { return indexedAt }, slog.New(slog.NewTextHandler(io.Discard, nil)))
}

func newServer(s *fakeStore, indexedAt time.Time, origins ...string) http.Handler {
	return newAPI(s, indexedAt, origins...).Handler()
}

// errorCode reads the code of an error answer. Every code the API answers
// with must be one the spec lists.
func errorCode(t *testing.T, rec *httptest.ResponseRecorder) string {
	t.Helper()
	var body errorBody
	if err := json.Unmarshal(rec.Body.Bytes(), &body); err != nil {
		t.Fatalf("error body %q: %v", rec.Body.String(), err)
	}
	if codes := specErrorCodes(t); !slices.Contains(codes, body.Error.Code) {
		t.Errorf("code %q is not one of the spec's %v", body.Error.Code, codes)
	}
	return body.Error.Code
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

const liveGrantID = "grant-bf5599b2d4d33f01"

// testnetPayments are two payments out of the live grant's account as the
// store gives them, newest first; paymentsJSON is how they go out.
func testnetPayments() []store.PaymentRow {
	paid := payment.Payment{
		TxID:      "0.0.7162784-1796375119-497923059",
		Consensus: 1796375125509209325,
		Payer:     "0.0.11728969",
		Payee:     "0.0.11718303",
		Asset:     usdc,
		Amount:    10000,
	}
	unmatched := paid
	unmatched.TxID = "0.0.7162784-1796375000-000000001"
	return []store.PaymentRow{
		{ID: 7, GrantID: liveGrantID, Payment: paid, Status: store.Matched,
			Receipt: &store.ReceiptRef{Sequence: 12, Consensus: 1796375129000000001, PostedBy: "0.0.11718303"}},
		{ID: 6, GrantID: liveGrantID, Payment: unmatched, Status: store.Unmatched},
	}
}

const paymentsJSON = `{"payments":[` +
	`{"id":7,"grantId":"grant-bf5599b2d4d33f01","txId":"0.0.7162784-1796375119-497923059","consensusTimestamp":"1796375125.509209325",` +
	`"settledAt":"2026-12-04T09:05:25.509209325Z","payer":"0.0.11728969","payee":"0.0.11718303","asset":"0.0.429274",` +
	`"amount":{"value":"10000","decimals":6,"symbol":"USDC"},"status":"matched",` +
	`"receipt":{"sequence":12,"consensusTimestamp":"1796375129.000000001","postedBy":"0.0.11718303"}},` +
	`{"id":6,"grantId":"grant-bf5599b2d4d33f01","txId":"0.0.7162784-1796375000-000000001","consensusTimestamp":"1796375125.509209325",` +
	`"settledAt":"2026-12-04T09:05:25.509209325Z","payer":"0.0.11728969","payee":"0.0.11718303","asset":"0.0.429274",` +
	`"amount":{"value":"10000","decimals":6,"symbol":"USDC"},"status":"unmatched","receipt":null}],` +
	`"next":null,"receiptTopic":"0.0.11730527","receiptWindowSeconds":300,"indexedAt":"2026-12-04T18:30:00.5Z"}`

func TestPayments(t *testing.T) {
	s := &fakeStore{payments: testnetPayments()}

	rec := get(t, newServer(s, indexedAt), http.MethodGet, "/payments")

	if rec.Code != http.StatusOK || rec.Header().Get("Content-Type") != "application/json" ||
		rec.Header().Get("X-Content-Type-Options") != "nosniff" {
		t.Fatalf("status %d, headers %v", rec.Code, rec.Header())
	}
	if s.view != testView || s.page != (store.Page{Limit: defaultLimit + 1}) || s.paymentsGrantID != "" {
		t.Errorf("store asked for %+v, page %+v, grant %q", s.view, s.page, s.paymentsGrantID)
	}
	if got := strings.TrimSpace(rec.Body.String()); got != paymentsJSON {
		t.Errorf("body:\n got %s\nwant %s", got, paymentsJSON)
	}
}

// grantId on /payments is a filter: the store is asked for that grant's
// payments, and not whether the grant exists, so an ID no grant has is an
// empty list.
func TestPaymentsOfOneGrant(t *testing.T) {
	tests := []struct {
		target, grantID string
	}{
		{"/payments?grantId=" + liveGrantID, liveGrantID},
		{"/payments?grantId=grant-0000000000000000", "grant-0000000000000000"},
	}
	for _, test := range tests {
		s := &fakeStore{payments: testnetPayments()}

		rec := get(t, newServer(s, indexedAt), http.MethodGet, test.target)

		if rec.Code != http.StatusOK {
			t.Fatalf("%s: status %d", test.target, rec.Code)
		}
		if s.view != testView || s.paymentsGrantID != test.grantID || s.grantID != "" {
			t.Errorf("%s: store asked for %+v, payments of %q, grant %q", test.target, s.view, s.paymentsGrantID, s.grantID)
		}
		if got := strings.TrimSpace(rec.Body.String()); got != paymentsJSON {
			t.Errorf("%s: body:\n got %s\nwant %s", test.target, got, paymentsJSON)
		}
	}
}

// A grantId without a value is no grant ID, not the absence of a filter: the
// client asked for one grant's payments, and every grant's would look like
// them.
func TestPaymentsOfNoGrantID(t *testing.T) {
	for _, target := range []string{"/payments?grantId=", "/payments?grantId", "/payments?limit=10&grantId=&before=5"} {
		s := &fakeStore{payments: testnetPayments()}

		rec := get(t, newServer(s, indexedAt), http.MethodGet, target)

		if code := errorCode(t, rec); rec.Code != http.StatusBadRequest || code != "invalid_grant_id" || s.paymentsAsked {
			t.Errorf("%s: status %d, code %q, payments asked %v", target, rec.Code, code, s.paymentsAsked)
		}
	}
}

func TestGrantPayments(t *testing.T) {
	s := &fakeStore{grants: testnetGrants(), payments: testnetPayments()}
	h := newGrantServer(s, indexedAt)

	rec := get(t, h, http.MethodGet, "/grants/"+liveGrantID+"/payments")

	if rec.Code != http.StatusOK || rec.Header().Get("Content-Type") != "application/json" ||
		rec.Header().Get("X-Content-Type-Options") != "nosniff" {
		t.Fatalf("status %d, headers %v", rec.Code, rec.Header())
	}
	// The grant is looked up as /grants/{grantId} looks it up, then its
	// payments are read as /payments reads them.
	if want := (store.GrantView{Feed: feed, Operator: operator, Now: clock}); s.grantView != want || s.grantID != liveGrantID {
		t.Errorf("store asked for grant %q in %+v", s.grantID, s.grantView)
	}
	if s.view != testView || s.page != (store.Page{Limit: defaultLimit + 1}) || s.paymentsGrantID != liveGrantID {
		t.Errorf("store asked for %+v, page %+v, payments of %q", s.view, s.page, s.paymentsGrantID)
	}
	if got := strings.TrimSpace(rec.Body.String()); got != paymentsJSON {
		t.Errorf("body:\n got %s\nwant %s", got, paymentsJSON)
	}
}

// A grant with no payments is an empty list; a grant the feed does not have
// is unknown_grant, and its payments are not read.
func TestGrantPaymentsOfNone(t *testing.T) {
	s := &fakeStore{grants: testnetGrants()}
	h := newGrantServer(s, indexedAt)

	rec := get(t, h, http.MethodGet, "/grants/grant-618cd77275eef0b0/payments")
	const body = `{"payments":[],"next":null,"receiptTopic":"0.0.11730527","receiptWindowSeconds":300,"indexedAt":"2026-12-04T18:30:00.5Z"}`
	if got := strings.TrimSpace(rec.Body.String()); rec.Code != http.StatusOK || got != body {
		t.Errorf("a grant with no payments: status %d, body %s", rec.Code, got)
	}

	s.paymentsAsked = false
	rec = get(t, h, http.MethodGet, "/grants/grant-0000000000000000/payments")
	if code := errorCode(t, rec); rec.Code != http.StatusNotFound || code != "unknown_grant" {
		t.Errorf("an unknown grant: status %d, code %q", rec.Code, code)
	}
	if s.grantID != "grant-0000000000000000" || s.paymentsAsked {
		t.Errorf("an unknown grant: store asked for grant %q, for payments %v", s.grantID, s.paymentsAsked)
	}
}

func TestPaymentsBeforeTheFirstPass(t *testing.T) {
	rec := get(t, newServer(&fakeStore{}, time.Time{}), http.MethodGet, "/payments")

	const body = `{"payments":[],"next":null,"receiptTopic":"0.0.11730527","receiptWindowSeconds":300,"indexedAt":null}`
	if got := strings.TrimSpace(rec.Body.String()); got != body {
		t.Errorf("body = %s", got)
	}
}

// One payment goes out as its item of /payments does, with the message of
// the receipt that matched it byte for byte as it was posted.
func TestPayment(t *testing.T) {
	const (
		matched = "0.0.7162784-1796375119-497923059"
		message = `{"amount":"10000","model":"<b>&</b>` + "\u2028" + `","txId":"0.0.7162784-1796375119-497923059"}`
	)
	s := &fakeStore{payments: testnetPayments(), messages: map[string]string{matched: message}}
	h := newServer(s, indexedAt)
	// The items of paymentsJSON, the matched one first.
	items := strings.SplitAfter(strings.TrimPrefix(paymentsJSON[:strings.Index(paymentsJSON, `],"next"`)], `{"payments":[`), `}},`)
	const header = `,"receiptTopic":"0.0.11730527","receiptWindowSeconds":300,"indexedAt":"2026-12-04T18:30:00.5Z"}`

	rec := get(t, h, http.MethodGet, "/payments/"+matched)

	if rec.Code != http.StatusOK || rec.Header().Get("Content-Type") != "application/json" ||
		rec.Header().Get("X-Content-Type-Options") != "nosniff" {
		t.Fatalf("status %d, headers %v", rec.Code, rec.Header())
	}
	if s.view != testView || s.paymentTxID != matched || s.paymentsAsked {
		t.Errorf("store asked for %+v, payment %q, the list %v", s.view, s.paymentTxID, s.paymentsAsked)
	}
	want := `{"payment":` + strings.TrimSuffix(items[0], ",") + `,"receiptMessage":` + message + header
	if got := strings.TrimSpace(rec.Body.String()); got != want {
		t.Errorf("body:\n got %s\nwant %s", got, want)
	}

	// A payment that is not matched has no receipt and no message.
	settled := testnetPayments()[1]
	settled.TxID, settled.Status = "0.0.7162784-1796375001-000000001", store.Settled
	s.payments = append(s.payments, settled)
	for _, test := range []struct{ txID, item string }{
		{"0.0.7162784-1796375000-000000001", items[1]},
		{"0.0.7162784-1796375001-000000001", strings.NewReplacer("1796375000", "1796375001", "unmatched", "settled").Replace(items[1])},
	} {
		rec := get(t, h, http.MethodGet, "/payments/"+test.txID)
		want := `{"payment":` + test.item + `,"receiptMessage":null` + header
		if got := strings.TrimSpace(rec.Body.String()); rec.Code != http.StatusOK || got != want {
			t.Errorf("%s: status %d, body:\n got %s\nwant %s", test.txID, rec.Code, got, want)
		}
	}
}

func TestPaymentBeforeTheFirstPass(t *testing.T) {
	s := &fakeStore{payments: testnetPayments()[1:]}

	rec := get(t, newServer(s, time.Time{}), http.MethodGet, "/payments/0.0.7162784-1796375000-000000001")

	const tail = `,"receiptMessage":null,"receiptTopic":"0.0.11730527","receiptWindowSeconds":300,"indexedAt":null}`
	if got := strings.TrimSpace(rec.Body.String()); rec.Code != http.StatusOK || !strings.HasSuffix(got, tail) {
		t.Errorf("status %d, body %s", rec.Code, got)
	}
}

// A transaction ID no payment has is payment_not_found, whether no transfer
// has it or one that is not a payment: the store gives only payments.
func TestUnknownPayment(t *testing.T) {
	s := &fakeStore{payments: testnetPayments()}

	rec := get(t, newServer(s, indexedAt), http.MethodGet, "/payments/0.0.7162784-1796375119-497923060")

	if code := errorCode(t, rec); rec.Code != http.StatusNotFound || code != "payment_not_found" {
		t.Errorf("status %d, code %q", rec.Code, code)
	}
	if s.paymentTxID != "0.0.7162784-1796375119-497923060" {
		t.Errorf("store asked for %q", s.paymentTxID)
	}
}

// A transaction ID is taken in the Mirror Node form and looked up as the
// Mirror Node writes it, the seconds without leading zeros; anything else
// cannot name a payment and is not looked up.
func TestPaymentTxID(t *testing.T) {
	tests := []struct {
		name, segment string
		// lookup is the ID the store is asked for, "" when the segment is no
		// transaction ID.
		lookup string
	}{
		{"as the Mirror Node writes it", "0.0.7162784-1796375119-497923059", "0.0.7162784-1796375119-497923059"},
		{"leading zeros in the seconds", "0.0.7162784-0001796375119-497923059", "0.0.7162784-1796375119-497923059"},
		{"seconds of zero", "0.0.7162784-000-000000001", "0.0.7162784-0-000000001"},
		{"another shard and realm", "1.2.3-1796375119-497923059", "1.2.3-1796375119-497923059"},
		{"the SDK form", "0.0.7162784@1796375119.497923059", ""},
		{"escaped SDK form", "0.0.7162784%401796375119.497923059", ""},
		{"short nanoseconds", "0.0.7162784-1796375119-49792305", ""},
		{"long nanoseconds", "0.0.7162784-1796375119-4979230590", ""},
		{"no seconds", "0.0.7162784--497923059", ""},
		{"seconds of 20 digits", "0.0.7162784-12345678901234567890-497923059", ""},
		{"no account", "-1796375119-497923059", ""},
		{"a leading zero in the account", "0.0.07162784-1796375119-497923059", ""},
		{"a payment's id", "7", ""},
		{"a grant ID", liveGrantID, ""},
		{"a space", "0.0.7162784-1796375119-497923059%20", ""},
		{"an escaped slash", "0.0.7162784-1796375119-497923059%2F", ""},
		{"a newline", "0.0.7162784-1796375119-497923059%0A", ""},
		{"not ASCII digits", "0.0.7162784-1796375119-49792305%D9%A9", ""},
	}
	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			s := &fakeStore{payments: testnetPayments()}
			rec := get(t, newServer(s, indexedAt), http.MethodGet, "/payments/"+test.segment)
			if test.lookup == "" {
				if code := errorCode(t, rec); rec.Code != http.StatusBadRequest || code != "invalid_tx_id" || s.paymentTxID != "" {
					t.Errorf("status %d, code %q, store asked for %q", rec.Code, code, s.paymentTxID)
				}
				return
			}
			if rec.Code == http.StatusBadRequest || s.paymentTxID != test.lookup {
				t.Errorf("status %d, store asked for %q, want %q", rec.Code, s.paymentTxID, test.lookup)
			}
		})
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
		{ID: 4, Receipt: valid},
		{ID: 3, Receipt: junk, Reason: store.NotFromPayee},
	}}

	rec := get(t, newServer(s, indexedAt), http.MethodGet, "/receipts?limit=2")

	if rec.Code != http.StatusOK || s.limit != 2 || s.view != testView {
		t.Fatalf("status %d, store limit %d, view %+v", rec.Code, s.limit, s.view)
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

// lists are the lists, each as the start of a URL a query parameter can
// follow.
var lists = []string{"/payments?", "/payments?grantId=" + liveGrantID + "&", "/receipts?", "/grants?",
	"/grants/" + liveGrantID + "/payments?"}

func TestLimit(t *testing.T) {
	s := &fakeStore{grants: testnetGrants()}
	h := newServer(s, time.Time{})

	for _, list := range lists {
		if rec := get(t, h, http.MethodGet, list+"limit=7"); rec.Code != http.StatusOK || s.limit != 7 {
			t.Errorf("%slimit=7: status %d, store limit %d", list, rec.Code, s.limit)
		}
		for _, raw := range []string{"0", "-1", "1001", "ten", "1.5"} {
			rec := get(t, h, http.MethodGet, list+"limit="+raw)
			if code := errorCode(t, rec); rec.Code != http.StatusBadRequest || code != "invalid_limit" {
				t.Errorf("%slimit=%s: status %d, code %q", list, raw, rec.Code, code)
			}
		}
	}
}

func TestWhenTheStoreFails(t *testing.T) {
	s := &fakeStore{err: errors.New("store: connection refused to db.internal")}
	h := newServer(s, time.Time{})

	// Payments fail after the grant was found.
	paymentsFail := newServer(&fakeStore{grants: testnetGrants(), paymentsErr: s.err}, time.Time{})

	for _, test := range []struct {
		h    http.Handler
		path string
	}{
		{h, "/payments"},
		{h, "/payments?grantId=" + liveGrantID},
		{h, "/payments/0.0.7162784-1796375119-497923059"},
		{h, "/receipts"},
		{h, "/grants"},
		{h, "/grants/" + liveGrantID},
		{h, "/grants/" + liveGrantID + "/payments"},
		{paymentsFail, "/grants/" + liveGrantID + "/payments"},
	} {
		rec := get(t, test.h, http.MethodGet, test.path)
		if code := errorCode(t, rec); rec.Code != http.StatusServiceUnavailable || code != "store_unavailable" {
			t.Errorf("%s: status %d, code %q", test.path, rec.Code, code)
		}
		// The store's error stays in the log.
		if strings.Contains(rec.Body.String(), "db.internal") {
			t.Errorf("%s: body leaks the store error: %s", test.path, rec.Body.String())
		}
	}
}

func TestRouting(t *testing.T) {
	h := newServer(&fakeStore{}, time.Time{})

	if rec := get(t, h, http.MethodGet, "/healthz"); rec.Code != http.StatusOK || rec.Body.String() != "ok\n" {
		t.Errorf("/healthz: status %d, body %q", rec.Code, rec.Body.String())
	}
	for _, path := range []string{"/payments", "/payments/0.0.7162784-1796375119-497923059", "/payments/7", "/receipts",
		"/grants", "/grants/grant-bf5599b2d4d33f01", "/grants/grant-bf5599b2d4d33f01/payments"} {
		for _, method := range []string{http.MethodPost, http.MethodDelete} {
			rec := get(t, h, method, path)
			if code := errorCode(t, rec); rec.Code != http.StatusMethodNotAllowed || code != "method_not_allowed" ||
				rec.Header().Get("Allow") != http.MethodGet {
				t.Errorf("%s %s: status %d, code %q, Allow %q", method, path, rec.Code, code, rec.Header().Get("Allow"))
			}
		}
	}
	// A grant ID is one whole segment, and so is a transaction ID; anything
	// else is no endpoint.
	for _, path := range []string{"/grants/", "/grants/grant-bf5599b2d4d33f01/result",
		"/grants/grant-bf5599b2d4d33f01/payments/", "/grants/grant-bf5599b2d4d33f01/payments/7",
		"/payments/", "/payments/0.0.7162784-1796375119-497923059/", "/payments/0.0.7162784-1796375119-497923059/receipt"} {
		rec := get(t, h, http.MethodGet, path)
		if code := errorCode(t, rec); rec.Code != http.StatusNotFound || code != "not_found" {
			t.Errorf("GET %s: status %d, code %q", path, rec.Code, code)
		}
	}
}

func TestCORS(t *testing.T) {
	const app, stranger = "https://app.example.com", "https://evil.example.com"
	grants := []store.GrantRow{{ID: 1, Grant: grant.Grant{Terms: grant.Terms{GrantID: "grant-bf5599b2d4d33f01"}}}}
	open := newServer(&fakeStore{grants: grants}, time.Time{})
	listed := newServer(&fakeStore{grants: grants}, time.Time{}, app, "http://localhost:5173")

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
	for _, path := range []string{"/receipts", "/grants", "/grants/grant-bf5599b2d4d33f01",
		"/grants/grant-bf5599b2d4d33f01/payments"} {
		for _, test := range tests {
			t.Run(path+", "+test.name, func(t *testing.T) {
				var header []string
				if test.origin != "" {
					header = []string{"Origin", test.origin}
				}
				rec := get(t, test.h, http.MethodGet, path, header...)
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
	}

	for _, path := range []string{"/payments", "/grants", "/grants/grant-bf5599b2d4d33f01",
		"/grants/grant-bf5599b2d4d33f01/payments"} {
		rec := get(t, listed, http.MethodOptions, path, "Origin", app, "Access-Control-Request-Method", "GET")
		if rec.Code != http.StatusNoContent || rec.Header().Get("Access-Control-Allow-Origin") != app ||
			rec.Header().Get("Access-Control-Allow-Methods") != http.MethodGet {
			t.Errorf("preflight %s: status %d, headers %v", path, rec.Code, rec.Header())
		}
	}
}

// A list asks the store for one entry more than the page holds; when it gets
// it, the page ends one short and next points below its last entry, on the
// same path and with the same filter.
func TestPages(t *testing.T) {
	var payments []store.PaymentRow
	var receipts []store.ReceiptRow
	var grants []store.GrantRow
	for id := int64(9); id >= 5; id-- {
		payments = append(payments, store.PaymentRow{ID: id, Status: store.Settled})
		receipts = append(receipts, store.ReceiptRow{ID: id, Receipt: receipt.Receipt{Message: []byte(`{}`)}})
		terms := grant.Terms{GrantID: fmt.Sprintf("grant-%016d", id)}
		grants = append(grants, store.GrantRow{ID: id, Grant: grant.Grant{Terms: terms}})
	}
	s := &fakeStore{payments: payments, receipts: receipts, grants: grants}
	h := newServer(s, time.Time{})

	const grantID = "grant-0000000000000009"
	tests := []struct {
		path string
		// filter is the query besides limit and before, which next keeps;
		// grantID the grant whose payments the store is asked for.
		filter, grantID string
	}{
		{"/payments", "", ""},
		{"/payments", "grantId=" + grantID, grantID},
		{"/receipts", "", ""},
		{"/grants", "", ""},
		{"/grants/" + grantID + "/payments", "", grantID},
	}
	for _, test := range tests {
		target := func(query string) string {
			if test.filter != "" {
				query = test.filter + "&" + query
			}
			return test.path + "?" + query
		}
		var page struct {
			Payments []struct{ ID int64 } `json:"payments"`
			Receipts []struct{ ID int64 } `json:"receipts"`
			Grants   []struct{ ID int64 } `json:"grants"`
			Next     *string              `json:"next"`
		}
		s.paymentsGrantID = ""
		rec := get(t, h, http.MethodGet, target("limit=2"))
		if err := json.Unmarshal(rec.Body.Bytes(), &page); err != nil {
			t.Fatal(err)
		}
		ids := slices.Concat(page.Payments, page.Receipts, page.Grants)
		if len(ids) != 2 || ids[0].ID != 9 || ids[1].ID != 8 {
			t.Errorf("%s: page = %+v", target("limit=2"), ids)
		}
		if s.page != (store.Page{Limit: 3}) || s.paymentsGrantID != test.grantID {
			t.Errorf("%s: store asked for %+v, payments of %q", target("limit=2"), s.page, s.paymentsGrantID)
		}
		// The query is written in the order of its names: before, grantId,
		// limit.
		if next := target("limit=2"); page.Next == nil || *page.Next != strings.Replace(next, "?", "?before=8&", 1) {
			t.Errorf("%s: next = %v", target("limit=2"), page.Next)
		}

		get(t, h, http.MethodGet, target("limit=2&before=8"))
		if s.page != (store.Page{Limit: 3, Before: 8}) {
			t.Errorf("%s: store asked for %+v", target("limit=2&before=8"), s.page)
		}

		// All five fit: no next page.
		rec = get(t, h, http.MethodGet, target("limit=5"))
		page.Next = nil
		if err := json.Unmarshal(rec.Body.Bytes(), &page); err != nil || page.Next != nil {
			t.Errorf("%s: next on the last page = %v, %v", target("limit=5"), page.Next, err)
		}

		for _, raw := range []string{"0", "-1", "ten", "1.5", "9223372036854775808"} {
			rec := get(t, h, http.MethodGet, target("before="+raw))
			if code := errorCode(t, rec); rec.Code != http.StatusBadRequest || code != "invalid_before" {
				t.Errorf("%s: status %d, code %q", target("before="+raw), rec.Code, code)
			}
		}
	}
}

// The two grants on the testnet feed as the store gives them, newest first:
// the second closed with its result in, the first live with no notice yet.
func testnetGrants() []store.GrantRow {
	terms := grant.Terms{
		Lab:      "lab-signer-test.probono.eth",
		Title:    "Policy signer network test",
		SpecURI:  "https://example.org/specs/signer-network-test.md",
		SpecHash: strings.Repeat("c", 64),
		Plan:     []grant.PlanLine{{Provider: "node-1.probono.eth", Model: "test-model", Calls: 2, UnitPrice: "10000"}},
		Budget:   "20000",
	}
	first, second := terms, terms
	first.GrantID, first.Account, first.FundBy, first.SpendBy = "grant-bf5599b2d4d33f01", "0.0.11728969", 1796392307, 1796395907
	second.GrantID, second.Account, second.FundBy, second.SpendBy = "grant-618cd77275eef0b0", "0.0.11728979", 1796390537, 1796394137
	return []store.GrantRow{
		{
			ID: 2,
			Grant: grant.Grant{
				Topic: feed, Sequence: 2, Consensus: 1796390517791053722, LabAccount: "0.0.11728963", Terms: second,
				AccountCreated: 1796390516179154232, CreationTxID: "0.0.11700642-1796390511-532265363",
			},
			Result: &store.NoticeRef{Sequence: 7, Consensus: 1796391000000000001, PostedBy: "0.0.11728963"},
			Closed: &store.NoticeRef{Sequence: 9, Consensus: 1796394200000000000, PostedBy: operator},
		},
		{
			ID: 1,
			Grant: grant.Grant{
				Topic: feed, Sequence: 1, Consensus: 1796390507393995708, LabAccount: "0.0.11728963", Terms: first,
				AccountCreated: 1796390506253854104, CreationTxID: "0.0.11700642-1796390501-487525582",
			},
			// Live is the store's word, even with spendBy long past: the
			// server does not work it out again.
			Live: true,
		},
	}
}

// clock is when the grant tests ask; the store judges liveness at it.
var clock = time.Date(2026, 12, 5, 10, 14, 3, 0, time.UTC)

const (
	closedGrantJSON = `{"id":2,"grantId":"grant-618cd77275eef0b0","account":"0.0.11728979","labAccount":"0.0.11728963",` +
		`"lab":"lab-signer-test.probono.eth","title":"Policy signer network test",` +
		`"specUri":"https://example.org/specs/signer-network-test.md",` +
		`"specHash":"cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc",` +
		`"plan":[{"provider":"node-1.probono.eth","model":"test-model","calls":2,` +
		`"unitPrice":{"value":"10000","decimals":6,"symbol":"USDC"}}],` +
		`"budget":{"value":"20000","decimals":6,"symbol":"USDC"},"fundBy":1796390537,"spendBy":1796394137,"live":false,` +
		`"request":{"sequence":2,"consensusTimestamp":"1796390517.791053722","postedAt":"2026-12-04T13:21:57.791053722Z",` +
		`"postedBy":"0.0.11728963"},` +
		`"accountCreation":{"txId":"0.0.11700642-1796390511-532265363","consensusTimestamp":"1796390516.179154232",` +
		`"createdAt":"2026-12-04T13:21:56.179154232Z"},` +
		`"result":{"sequence":7,"consensusTimestamp":"1796391000.000000001","postedBy":"0.0.11728963"},` +
		`"closed":{"sequence":9,"consensusTimestamp":"1796394200.000000000","postedBy":"0.0.11700642"}}`
	liveGrantJSON = `{"id":1,"grantId":"grant-bf5599b2d4d33f01","account":"0.0.11728969","labAccount":"0.0.11728963",` +
		`"lab":"lab-signer-test.probono.eth","title":"Policy signer network test",` +
		`"specUri":"https://example.org/specs/signer-network-test.md",` +
		`"specHash":"cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc",` +
		`"plan":[{"provider":"node-1.probono.eth","model":"test-model","calls":2,` +
		`"unitPrice":{"value":"10000","decimals":6,"symbol":"USDC"}}],` +
		`"budget":{"value":"20000","decimals":6,"symbol":"USDC"},"fundBy":1796392307,"spendBy":1796395907,"live":true,` +
		`"request":{"sequence":1,"consensusTimestamp":"1796390507.393995708","postedAt":"2026-12-04T13:21:47.393995708Z",` +
		`"postedBy":"0.0.11728963"},` +
		`"accountCreation":{"txId":"0.0.11700642-1796390501-487525582","consensusTimestamp":"1796390506.253854104",` +
		`"createdAt":"2026-12-04T13:21:46.253854104Z"},` +
		`"result":null,"closed":null}`
)

func newGrantServer(s *fakeStore, indexedAt time.Time) http.Handler {
	api := newAPI(s, indexedAt)
	api.now = func() time.Time { return clock }
	return api.Handler()
}

func TestGrants(t *testing.T) {
	s := &fakeStore{grants: testnetGrants()}

	rec := get(t, newGrantServer(s, indexedAt), http.MethodGet, "/grants")

	if rec.Code != http.StatusOK || rec.Header().Get("Content-Type") != "application/json" ||
		rec.Header().Get("X-Content-Type-Options") != "nosniff" {
		t.Fatalf("status %d, headers %v", rec.Code, rec.Header())
	}
	if want := (store.GrantView{Feed: feed, Operator: operator, Now: clock}); s.grantView != want ||
		s.page != (store.Page{Limit: defaultLimit + 1}) {
		t.Errorf("store asked for %+v, page %+v", s.grantView, s.page)
	}
	const body = `{"grants":[` + closedGrantJSON + `,` + liveGrantJSON + `],` +
		`"next":null,"requestFeed":"0.0.11726411","indexedAt":"2026-12-04T18:30:00.5Z"}`
	if got := strings.TrimSpace(rec.Body.String()); got != body {
		t.Errorf("body:\n got %s\nwant %s", got, body)
	}
}

func TestGrantsBeforeTheFirstPass(t *testing.T) {
	rec := get(t, newGrantServer(&fakeStore{}, time.Time{}), http.MethodGet, "/grants")

	const body = `{"grants":[],"next":null,"requestFeed":"0.0.11726411","indexedAt":null}`
	if got := strings.TrimSpace(rec.Body.String()); rec.Code != http.StatusOK || got != body {
		t.Errorf("status %d, body %s", rec.Code, got)
	}
}

func TestGrant(t *testing.T) {
	s := &fakeStore{grants: testnetGrants()}
	h := newGrantServer(s, indexedAt)

	tests := []struct {
		grantID, grant string
	}{
		{"grant-618cd77275eef0b0", closedGrantJSON},
		{"grant-bf5599b2d4d33f01", liveGrantJSON},
	}
	for _, test := range tests {
		s.grantView = store.GrantView{}
		rec := get(t, h, http.MethodGet, "/grants/"+test.grantID)

		if rec.Code != http.StatusOK || rec.Header().Get("Content-Type") != "application/json" ||
			rec.Header().Get("X-Content-Type-Options") != "nosniff" {
			t.Fatalf("%s: status %d, headers %v", test.grantID, rec.Code, rec.Header())
		}
		if want := (store.GrantView{Feed: feed, Operator: operator, Now: clock}); s.grantView != want || s.grantID != test.grantID {
			t.Errorf("%s: store asked for %+v, grant %q", test.grantID, s.grantView, s.grantID)
		}
		body := `{"grant":` + test.grant + `,"requestFeed":"0.0.11726411","indexedAt":"2026-12-04T18:30:00.5Z"}`
		if got := strings.TrimSpace(rec.Body.String()); got != body {
			t.Errorf("%s: body:\n got %s\nwant %s", test.grantID, got, body)
		}
	}
}

// Amounts go out as the request states them, also past what an int64 holds,
// and a plan keeps its order.
func TestGrantAmounts(t *testing.T) {
	g := testnetGrants()[1]
	g.Plan = []grant.PlanLine{
		{Provider: "node-2.probono.eth", Model: "big", Calls: 1, UnitPrice: "9999999999999999999"},
		{Provider: "node-1.probono.eth", Model: "free", Calls: 9007199254740991, UnitPrice: "0"},
	}
	g.Budget = "9999999999999999999"
	h := newGrantServer(&fakeStore{grants: []store.GrantRow{g}}, indexedAt)

	rec := get(t, h, http.MethodGet, "/grants/"+g.GrantID)

	var got struct {
		Grant struct {
			Plan   json.RawMessage `json:"plan"`
			Budget json.RawMessage `json:"budget"`
		} `json:"grant"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &got); err != nil {
		t.Fatal(err)
	}
	const plan = `[{"provider":"node-2.probono.eth","model":"big","calls":1,` +
		`"unitPrice":{"value":"9999999999999999999","decimals":6,"symbol":"USDC"}},` +
		`{"provider":"node-1.probono.eth","model":"free","calls":9007199254740991,` +
		`"unitPrice":{"value":"0","decimals":6,"symbol":"USDC"}}]`
	if string(got.Grant.Plan) != plan {
		t.Errorf("plan:\n got %s\nwant %s", got.Grant.Plan, plan)
	}
	if string(got.Grant.Budget) != `{"value":"9999999999999999999","decimals":6,"symbol":"USDC"}` {
		t.Errorf("budget = %s", got.Grant.Budget)
	}
}

// Liveness is judged when the request comes, not when the server started.
func TestGrantViewFollowsTheClock(t *testing.T) {
	s := &fakeStore{grants: testnetGrants()}
	api := newAPI(s, indexedAt)
	now := clock
	api.now = func() time.Time { return now }
	h := api.Handler()

	for _, path := range []string{"/grants", "/grants/grant-bf5599b2d4d33f01", "/grants/grant-bf5599b2d4d33f01/payments"} {
		for _, at := range []time.Time{clock, clock.Add(time.Hour)} {
			now = at
			if rec := get(t, h, http.MethodGet, path); rec.Code != http.StatusOK || !s.grantView.Now.Equal(at) {
				t.Errorf("%s at %v: status %d, store asked at %v", path, at, rec.Code, s.grantView.Now)
			}
		}
	}
}

func TestUnknownGrant(t *testing.T) {
	s := &fakeStore{grants: testnetGrants()}
	h := newGrantServer(s, indexedAt)

	rec := get(t, h, http.MethodGet, "/grants/grant-0000000000000000")

	if code := errorCode(t, rec); rec.Code != http.StatusNotFound || code != "unknown_grant" {
		t.Errorf("status %d, code %q", rec.Code, code)
	}
	if s.grantID != "grant-0000000000000000" {
		t.Errorf("store asked for %q", s.grantID)
	}
}

// A grant ID is checked the same way wherever it is taken: in the path of
// /grants/{grantId} and /grants/{grantId}/payments, and as the filter of
// /payments, which is decoded from the query first.
func TestInvalidGrantID(t *testing.T) {
	tests := []struct {
		name, segment string
		valid         bool
	}{
		{"shortest", "abcd", true},
		{"longest", strings.Repeat("a", 40), true},
		{"dashes and digits only", "0-0-", true},
		{"too short", "abc", false},
		{"too long", strings.Repeat("a", 41), false},
		{"upper case", "Grant-bf5599b2d4d33f01", false},
		{"underscore", "grant_bf5599b2d4d33f01", false},
		{"dot", "grant.bf5599b2d4d33f01", false},
		{"escaped space", "grant%20bf5599b2d4d33f01", false},
		{"escaped slash", "grant%2Fbf5599b2d4d33f01", false},
		{"not ASCII", "gr%C3%A4nt-bf5599b2d4d33f01", false},
	}
	targets := []struct {
		format string
		// lookup says whether a valid ID is looked up, and so unknown in an
		// empty store, or only passed on as a filter.
		lookup bool
	}{
		{"/grants/%s", true},
		{"/grants/%s/payments", true},
		{"/payments?grantId=%s", false},
	}
	for _, target := range targets {
		for _, test := range tests {
			path := fmt.Sprintf(target.format, test.segment)
			t.Run(path, func(t *testing.T) {
				s := &fakeStore{}
				rec := get(t, newGrantServer(s, indexedAt), http.MethodGet, path)
				switch {
				case test.valid && target.lookup:
					if code := errorCode(t, rec); rec.Code != http.StatusNotFound || code != "unknown_grant" || s.grantID != test.segment {
						t.Errorf("status %d, code %q, store asked for %q", rec.Code, code, s.grantID)
					}
				case test.valid:
					if rec.Code != http.StatusOK || s.paymentsGrantID != test.segment {
						t.Errorf("status %d, store asked for payments of %q", rec.Code, s.paymentsGrantID)
					}
				// An ID that cannot be one is not looked up, nor are payments
				// read for it.
				default:
					if code := errorCode(t, rec); rec.Code != http.StatusBadRequest || code != "invalid_grant_id" ||
						s.grantID != "" || s.paymentsAsked {
						t.Errorf("status %d, code %q, store asked for %q, for payments %v", rec.Code, code, s.grantID, s.paymentsAsked)
					}
				}
			})
		}
	}
}
