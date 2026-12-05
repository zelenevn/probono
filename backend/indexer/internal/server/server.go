// Package server is the indexer's read-only HTTP API.
package server

import (
	"context"
	_ "embed"
	"encoding/json"
	"io"
	"log/slog"
	"net/http"
	"net/url"
	"slices"
	"strconv"
	"time"

	"github.com/zelenevn/probono/backend/indexer/internal/grant"
	"github.com/zelenevn/probono/backend/indexer/internal/mirror"
	"github.com/zelenevn/probono/backend/indexer/internal/store"
)

const (
	defaultLimit = 100
	maxLimit     = 1000

	headerContentType = "Content-Type"
	headerNoSniff     = "X-Content-Type-Options"
	contentTypeJSON   = "application/json"
)

// openAPISpec describes the endpoints below; docsPage renders it with Swagger UI.
var (
	//go:embed openapi.json
	openAPISpec []byte
	//go:embed docs.html
	docsPage []byte
)

// Store is the store as the API reads it.
type Store interface {
	Payments(ctx context.Context, v store.View, page store.Page, grantID string) ([]store.PaymentRow, error)
	Payment(ctx context.Context, v store.View, txID string) (store.PaymentReceipt, bool, error)
	Receipts(ctx context.Context, v store.View, page store.Page) ([]store.ReceiptRow, error)
	Grants(ctx context.Context, v store.GrantView, page store.Page) ([]store.GrantRow, error)
	Grant(ctx context.Context, v store.GrantView, grantID string) (store.GrantRow, bool, error)
}

type Config struct {
	// Asset is the asset payments are listed in; Symbol and Decimals say how
	// to print an amount of it.
	Asset    string
	Symbol   string
	Decimals int
	// ReceiptTopic is the receipt log, ReceiptWindow how long after its
	// payment a receipt still counts, and MirrorLag how far the Mirror Node
	// may trail consensus.
	ReceiptTopic  string
	ReceiptWindow time.Duration
	MirrorLag     time.Duration
	// RequestFeed is the topic grants are read from; Operator is the policy
	// signer's operator account, the only one whose grant.closed counts.
	// Payments are those out of these grants' accounts.
	RequestFeed string
	Operator    string
	// Facilitator is the account that pays the fee of an x402 payment: a
	// debit of a grant's account is a payment only when it paid the fee.
	Facilitator string
	// CORSOrigins are the origins a browser may read the API from; a single
	// "*" allows any.
	CORSOrigins []string
}

type Server struct {
	cfg       Config
	store     Store
	indexedAt func() time.Time
	// now is the clock a grant's liveness is judged by.
	now func() time.Time
	log *slog.Logger
}

// New takes indexedAt from the poller: the time what is stored is complete
// up to, or the zero time before the first pass in which no source failed.
func New(cfg Config, store Store, indexedAt func() time.Time, log *slog.Logger) *Server {
	return &Server{cfg: cfg, store: store, indexedAt: indexedAt, now: time.Now, log: log}
}

func (s *Server) Handler() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("GET /healthz", s.healthz)
	mux.HandleFunc("GET /payments", s.listPayments)
	mux.HandleFunc("GET /payments/{txId}", s.getPayment)
	mux.HandleFunc("GET /receipts", s.listReceipts)
	mux.HandleFunc("GET /grants", s.listGrants)
	mux.HandleFunc("GET /grants/{grantId}", s.getGrant)
	mux.HandleFunc("GET /grants/{grantId}/payments", s.listGrantPayments)
	mux.HandleFunc("GET /openapi.json", serveStatic(contentTypeJSON, openAPISpec))
	mux.HandleFunc("GET /docs", serveStatic("text/html; charset=utf-8", docsPage))
	// The bare address is where a person looks first.
	mux.HandleFunc("GET /{$}", func(w http.ResponseWriter, r *http.Request) {
		http.Redirect(w, r, "/docs", http.StatusFound)
	})
	// Without these the catch-all would answer a wrong method with 404.
	for _, path := range []string{"/healthz", "/payments", "/payments/{txId}", "/receipts", "/grants",
		"/grants/{grantId}", "/grants/{grantId}/payments", "/openapi.json", "/docs"} {
		mux.HandleFunc(path, methodNotAllowed)
	}
	mux.HandleFunc("/", notFound)
	return s.cors(mux)
}

func serveStatic(contentType string, body []byte) http.HandlerFunc {
	return func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set(headerContentType, contentType)
		w.Header().Set(headerNoSniff, "nosniff")
		w.Write(body)
	}
}

// cors lets the web app read the API from another origin. Everything served
// here is public ledger data and no request carries credentials, so allowing
// an origin gives it nothing it could not read from the Mirror Node.
func (s *Server) cors(next http.Handler) http.Handler {
	anyOrigin := slices.Contains(s.cfg.CORSOrigins, "*")
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		origin := r.Header.Get("Origin")
		if !anyOrigin {
			// The answer depends on who asks; a shared cache must know.
			w.Header().Add("Vary", "Origin")
		}
		switch {
		case origin == "":
		case anyOrigin:
			w.Header().Set("Access-Control-Allow-Origin", "*")
		case slices.Contains(s.cfg.CORSOrigins, origin):
			w.Header().Set("Access-Control-Allow-Origin", origin)
		}
		if r.Method == http.MethodOptions && origin != "" && r.Header.Get("Access-Control-Request-Method") != "" {
			w.Header().Set("Access-Control-Allow-Methods", http.MethodGet)
			w.Header().Set("Access-Control-Max-Age", "600")
			w.WriteHeader(http.StatusNoContent)
			return
		}
		next.ServeHTTP(w, r)
	})
}

func (s *Server) healthz(w http.ResponseWriter, _ *http.Request) {
	w.Header().Set(headerContentType, "text/plain; charset=utf-8")
	io.WriteString(w, "ok\n")
}

// view is what a read of payments or receipts is about. Receipts need the
// grants and the facilitator too: whether a receipt is valid depends on
// which transfers are payments.
func (s *Server) view() store.View {
	return store.View{
		Asset:       s.cfg.Asset,
		Topic:       s.cfg.ReceiptTopic,
		Window:      s.cfg.ReceiptWindow,
		Lag:         s.cfg.MirrorLag,
		Feed:        s.cfg.RequestFeed,
		Operator:    s.cfg.Operator,
		Facilitator: s.cfg.Facilitator,
	}
}

// listHeader is what every list carries besides its items.
type listHeader struct {
	// Next is the path of the next page, older entries, or null on the last
	// page.
	Next *string `json:"next"`
	receiptHeader
}

// receiptHeader is what an answer about payments or receipts carries besides
// them: the rules their states were worked out by.
type receiptHeader struct {
	ReceiptTopic         string `json:"receiptTopic"`
	ReceiptWindowSeconds int64  `json:"receiptWindowSeconds"`
	// IndexedAt is the time the answer is complete up to, or null until a
	// pass has read every source as far as it could.
	IndexedAt *string `json:"indexedAt"`
}

func (s *Server) header(next *string) listHeader {
	return listHeader{Next: next, receiptHeader: s.receiptHeader()}
}

func (s *Server) receiptHeader() receiptHeader {
	return receiptHeader{
		ReceiptTopic:         s.cfg.ReceiptTopic,
		ReceiptWindowSeconds: int64(s.cfg.ReceiptWindow / time.Second),
		IndexedAt:            s.indexedAtField(),
	}
}

// indexedAtField is indexedAt as an answer writes it, null before the first
// pass in which no source failed.
func (s *Server) indexedAtField() *string {
	at := s.indexedAt()
	if at.IsZero() {
		return nil
	}
	formatted := formatTime(at.UnixNano())
	return &formatted
}

// amount is an amount of the configured asset; value is in its smallest unit.
func (s *Server) amount(value string) amountBody {
	return amountBody{Value: value, Decimals: s.cfg.Decimals, Symbol: s.cfg.Symbol}
}

type paymentList struct {
	// Payments are newest first.
	Payments []paymentBody `json:"payments"`
	listHeader
}

type paymentBody struct {
	// ID is the transfer's: it counts up in the order transfers were
	// stored, so it skips the transfers that are not payments. Pages follow
	// it.
	ID int64 `json:"id"`
	// GrantID is the grant whose account paid; Payer is that account.
	GrantID string `json:"grantId"`
	// TxID is in the Mirror Node form, 0.0.x-seconds-nanos.
	TxID string `json:"txId"`
	// ConsensusTimestamp is the Mirror Node's "seconds.nanos".
	ConsensusTimestamp string     `json:"consensusTimestamp"`
	SettledAt          string     `json:"settledAt"`
	Payer              string     `json:"payer"`
	Payee              string     `json:"payee"`
	Asset              string     `json:"asset"`
	Amount             amountBody `json:"amount"`
	// Status is settled, matched or unmatched.
	Status string `json:"status"`
	// Receipt is the receipt that matched, null unless matched.
	Receipt *receiptRef `json:"receipt"`
}

// amountBody is an amount as the web app reads it: an integer string in the
// asset's smallest unit.
type amountBody struct {
	Value    string `json:"value"`
	Decimals int    `json:"decimals"`
	Symbol   string `json:"symbol"`
}

type receiptRef struct {
	Sequence           int64  `json:"sequence"`
	ConsensusTimestamp string `json:"consensusTimestamp"`
	PostedBy           string `json:"postedBy"`
}

// listPayments answers /payments: every grant's payments, or with grantId
// one grant's. An ID no grant has gives an empty list, as a filter that
// matches nothing does, so the store is not asked about the grant. A grantId
// without a value is no grant ID and answers 400: read as no filter, it
// would list every grant's payments to a client that asked for one grant's.
func (s *Server) listPayments(w http.ResponseWriter, r *http.Request) {
	page, ok := readPage(w, r)
	if !ok {
		return
	}
	query := r.URL.Query()
	grantID := query.Get("grantId")
	var filter url.Values
	if query.Has("grantId") {
		if !checkGrantID(w, grantID) {
			return
		}
		filter = url.Values{"grantId": {grantID}}
	}
	s.writePayments(w, r, page, grantID, filter)
}

// listGrantPayments answers /grants/{grantId}/payments: one grant's
// payments, and 404 for a grant the feed does not have, as /grants/{grantId}
// answers.
func (s *Server) listGrantPayments(w http.ResponseWriter, r *http.Request) {
	grantID := r.PathValue("grantId")
	if !checkGrantID(w, grantID) {
		return
	}
	page, ok := readPage(w, r)
	if !ok {
		return
	}
	if _, found := s.findGrant(w, r, grantID); !found {
		return
	}
	s.writePayments(w, r, page, grantID, nil)
}

// writePayments answers with a page of the payments of the grant grantID,
// or of every grant for "". filter is the query that picked them, which the
// next page keeps.
func (s *Server) writePayments(w http.ResponseWriter, r *http.Request, page store.Page, grantID string, filter url.Values) {
	payments, err := s.store.Payments(r.Context(), s.view(), ask(page), grantID)
	if err != nil {
		s.storeFailed(w, r, "listing payments failed", err)
		return
	}
	var next *string
	if len(payments) > page.Limit {
		payments = payments[:page.Limit]
		next = nextPage(r, page, payments[len(payments)-1].ID, filter)
	}

	// An empty list is [], not null.
	list := paymentList{Payments: make([]paymentBody, 0, len(payments)), listHeader: s.header(next)}
	for _, p := range payments {
		list.Payments = append(list.Payments, s.paymentBody(p))
	}
	writeJSON(w, http.StatusOK, list)
}

func (s *Server) paymentBody(p store.PaymentRow) paymentBody {
	body := paymentBody{
		ID:                 p.ID,
		GrantID:            p.GrantID,
		TxID:               p.TxID,
		ConsensusTimestamp: mirror.FormatTimestamp(p.Consensus),
		SettledAt:          formatTime(p.Consensus),
		Payer:              p.Payer,
		Payee:              p.Payee,
		Asset:              p.Asset,
		Amount:             s.amount(strconv.FormatInt(p.Amount, 10)),
		Status:             p.Status,
	}
	if p.Receipt != nil {
		body.Receipt = &receiptRef{
			Sequence:           p.Receipt.Sequence,
			ConsensusTimestamp: mirror.FormatTimestamp(p.Receipt.Consensus),
			PostedBy:           p.Receipt.PostedBy,
		}
	}
	return body
}

type paymentAnswer struct {
	Payment paymentBody `json:"payment"`
	// ReceiptMessage is the usage.receipt that matched the payment, as
	// posted; null unless the payment is matched.
	ReceiptMessage json.RawMessage `json:"receiptMessage"`
	receiptHeader
}

// getPayment answers /payments/{txId}: one of the payments /payments lists,
// by its transaction ID, with the message of the receipt that matched it. The
// ID is taken with leading zeros in its seconds too, as a usage.receipt may
// state it, and looked up as the Mirror Node writes it. A value that is no
// transaction ID cannot name a payment, so the store is not asked about it.
func (s *Server) getPayment(w http.ResponseWriter, r *http.Request) {
	txID, ok := mirror.TxID(r.PathValue("txId"))
	if !ok {
		writeError(w, http.StatusBadRequest, "invalid_tx_id",
			"a transaction ID is in the Mirror Node form, 0.0.7162784-1796402565-237310203")
		return
	}
	p, found, err := s.store.Payment(r.Context(), s.view(), txID)
	if err != nil {
		s.storeFailed(w, r, "reading a payment failed", err)
		return
	}
	if !found {
		writeError(w, http.StatusNotFound, "payment_not_found", "no payment out of a grant's account has this transaction ID")
		return
	}
	// A nil message goes out as null.
	writeJSON(w, http.StatusOK, paymentAnswer{
		Payment:        s.paymentBody(p.PaymentRow),
		ReceiptMessage: json.RawMessage(p.Message),
		receiptHeader:  s.receiptHeader(),
	})
}

type receiptList struct {
	// Receipts are newest first.
	Receipts []receiptBody `json:"receipts"`
	listHeader
}

type receiptBody struct {
	// ID counts up in the order receipts were stored; pages follow it.
	ID                 int64  `json:"id"`
	Sequence           int64  `json:"sequence"`
	ConsensusTimestamp string `json:"consensusTimestamp"`
	PostedAt           string `json:"postedAt"`
	// PostedBy is the account that paid for the message.
	PostedBy string `json:"postedBy"`
	// TxID and Amount are the payment the receipt names, as it states them,
	// with the seconds of TxID written as the Mirror Node writes them.
	TxID   string `json:"txId"`
	Amount string `json:"amount"`
	// State is valid or invalid; Reason says why an invalid one is.
	State  string  `json:"state"`
	Reason *string `json:"reason"`
	// Message is the usage.receipt as posted.
	Message json.RawMessage `json:"message"`
}

const (
	stateValid   = "valid"
	stateInvalid = "invalid"
)

func (s *Server) listReceipts(w http.ResponseWriter, r *http.Request) {
	page, ok := readPage(w, r)
	if !ok {
		return
	}
	receipts, err := s.store.Receipts(r.Context(), s.view(), ask(page))
	if err != nil {
		s.storeFailed(w, r, "listing receipts failed", err)
		return
	}
	var next *string
	if len(receipts) > page.Limit {
		receipts = receipts[:page.Limit]
		next = nextPage(r, page, receipts[len(receipts)-1].ID, nil)
	}

	list := receiptList{Receipts: make([]receiptBody, 0, len(receipts)), listHeader: s.header(next)}
	for _, rc := range receipts {
		body := receiptBody{
			ID:                 rc.ID,
			Sequence:           rc.Sequence,
			ConsensusTimestamp: mirror.FormatTimestamp(rc.Consensus),
			PostedAt:           formatTime(rc.Consensus),
			PostedBy:           rc.PostedBy,
			TxID:               rc.TxID,
			Amount:             rc.Amount,
			State:              stateValid,
			Message:            json.RawMessage(rc.Message),
		}
		if rc.Reason != "" {
			reason := rc.Reason
			body.State, body.Reason = stateInvalid, &reason
		}
		list.Receipts = append(list.Receipts, body)
	}
	writeJSON(w, http.StatusOK, list)
}

// grantView is what a read of grants is about, judged at the time of the
// request: a grant stops being live with no new fact on the ledger.
func (s *Server) grantView() store.GrantView {
	return store.GrantView{Feed: s.cfg.RequestFeed, Operator: s.cfg.Operator, Now: s.now()}
}

// feedHeader is what an answer about grants carries besides them. Grants are
// worked out by the feed's rules, not the receipt log's, so the receipt
// fields are not here.
type feedHeader struct {
	// RequestFeed is the topic the grants were read from.
	RequestFeed string `json:"requestFeed"`
	// IndexedAt is as in listHeader.
	IndexedAt *string `json:"indexedAt"`
}

func (s *Server) feedHeader() feedHeader {
	return feedHeader{RequestFeed: s.cfg.RequestFeed, IndexedAt: s.indexedAtField()}
}

type grantList struct {
	// Grants are newest first.
	Grants []grantBody `json:"grants"`
	// Next is as in listHeader.
	Next *string `json:"next"`
	feedHeader
}

type grantAnswer struct {
	Grant grantBody `json:"grant"`
	feedHeader
}

type grantBody struct {
	// ID counts up in the order grants were stored; pages follow it.
	ID      int64  `json:"id"`
	GrantID string `json:"grantId"`
	// Account is the grant's own account; LabAccount is the lab it was
	// opened for, which posted the request.
	Account    string `json:"account"`
	LabAccount string `json:"labAccount"`
	// Lab is the ENS name the request gives, not checked.
	Lab      string         `json:"lab"`
	Title    string         `json:"title"`
	SpecURI  string         `json:"specUri"`
	SpecHash string         `json:"specHash"`
	Plan     []planLineBody `json:"plan"`
	Budget   amountBody     `json:"budget"`
	// FundBy and SpendBy are Unix seconds, as the request states them.
	FundBy  int64 `json:"fundBy"`
	SpendBy int64 `json:"spendBy"`
	// Live is false once the grant is finished.
	Live            bool            `json:"live"`
	Request         requestRef      `json:"request"`
	AccountCreation accountCreation `json:"accountCreation"`
	// Result and Closed are the notices that count, null while there is
	// none.
	Result *noticeRef `json:"result"`
	Closed *noticeRef `json:"closed"`
}

type planLineBody struct {
	Provider  string     `json:"provider"`
	Model     string     `json:"model"`
	Calls     int64      `json:"calls"`
	UnitPrice amountBody `json:"unitPrice"`
}

// requestRef is the grant.request on the feed.
type requestRef struct {
	Sequence           int64  `json:"sequence"`
	ConsensusTimestamp string `json:"consensusTimestamp"`
	PostedAt           string `json:"postedAt"`
	PostedBy           string `json:"postedBy"`
}

// accountCreation is the transaction that created the grant's account.
type accountCreation struct {
	TxID               string `json:"txId"`
	ConsensusTimestamp string `json:"consensusTimestamp"`
	CreatedAt          string `json:"createdAt"`
}

// noticeRef is a grant.result or grant.closed on the feed.
type noticeRef struct {
	Sequence           int64  `json:"sequence"`
	ConsensusTimestamp string `json:"consensusTimestamp"`
	PostedBy           string `json:"postedBy"`
}

func (s *Server) listGrants(w http.ResponseWriter, r *http.Request) {
	page, ok := readPage(w, r)
	if !ok {
		return
	}
	grants, err := s.store.Grants(r.Context(), s.grantView(), ask(page))
	if err != nil {
		s.storeFailed(w, r, "listing grants failed", err)
		return
	}
	var next *string
	if len(grants) > page.Limit {
		grants = grants[:page.Limit]
		next = nextPage(r, page, grants[len(grants)-1].ID, nil)
	}

	list := grantList{Grants: make([]grantBody, 0, len(grants)), Next: next, feedHeader: s.feedHeader()}
	for _, g := range grants {
		list.Grants = append(list.Grants, s.grantBody(g))
	}
	writeJSON(w, http.StatusOK, list)
}

func (s *Server) getGrant(w http.ResponseWriter, r *http.Request) {
	grantID := r.PathValue("grantId")
	if !checkGrantID(w, grantID) {
		return
	}
	g, found := s.findGrant(w, r, grantID)
	if !found {
		return
	}
	writeJSON(w, http.StatusOK, grantAnswer{Grant: s.grantBody(g), feedHeader: s.feedHeader()})
}

// checkGrantID answers 400 when grantID is not a grant ID by the schema. Such
// an ID cannot name a grant, so the store is not asked about it.
func checkGrantID(w http.ResponseWriter, grantID string) bool {
	if !grant.ValidID(grantID) {
		writeError(w, http.StatusBadRequest, "invalid_grant_id", "a grant ID is 4 to 40 of a-z, 0-9 and -")
		return false
	}
	return true
}

// findGrant reads the grant with the ID grantID. It answers 404 when the
// feed has no such grant and 503 when the store fails, and returns false
// then.
func (s *Server) findGrant(w http.ResponseWriter, r *http.Request, grantID string) (store.GrantRow, bool) {
	g, found, err := s.store.Grant(r.Context(), s.grantView(), grantID)
	if err != nil {
		s.storeFailed(w, r, "reading a grant failed", err)
		return store.GrantRow{}, false
	}
	if !found {
		writeError(w, http.StatusNotFound, "unknown_grant", "no grant with this ID on the request feed")
	}
	return g, found
}

func (s *Server) grantBody(g store.GrantRow) grantBody {
	plan := make([]planLineBody, 0, len(g.Plan))
	for _, line := range g.Plan {
		plan = append(plan, planLineBody{
			Provider:  line.Provider,
			Model:     line.Model,
			Calls:     line.Calls,
			UnitPrice: s.amount(line.UnitPrice),
		})
	}
	return grantBody{
		ID:         g.ID,
		GrantID:    g.GrantID,
		Account:    g.Account,
		LabAccount: g.LabAccount,
		Lab:        g.Lab,
		Title:      g.Title,
		SpecURI:    g.SpecURI,
		SpecHash:   g.SpecHash,
		Plan:       plan,
		Budget:     s.amount(g.Budget),
		FundBy:     g.FundBy,
		SpendBy:    g.SpendBy,
		Live:       g.Live,
		Request: requestRef{
			Sequence:           g.Sequence,
			ConsensusTimestamp: mirror.FormatTimestamp(g.Consensus),
			PostedAt:           formatTime(g.Consensus),
			PostedBy:           g.LabAccount,
		},
		AccountCreation: accountCreation{
			TxID:               g.CreationTxID,
			ConsensusTimestamp: mirror.FormatTimestamp(g.AccountCreated),
			CreatedAt:          formatTime(g.AccountCreated),
		},
		Result: toNoticeRef(g.Result),
		Closed: toNoticeRef(g.Closed),
	}
}

func toNoticeRef(n *store.NoticeRef) *noticeRef {
	if n == nil {
		return nil
	}
	return &noticeRef{
		Sequence:           n.Sequence,
		ConsensusTimestamp: mirror.FormatTimestamp(n.Consensus),
		PostedBy:           n.PostedBy,
	}
}

// readPage reads the page a list request asks for: limit, the page size, 1
// to maxLimit; before, the ID the page starts below, none for the newest
// page. It answers 400 when either is not one.
func readPage(w http.ResponseWriter, r *http.Request) (store.Page, bool) {
	page := store.Page{Limit: defaultLimit}
	query := r.URL.Query()
	if raw := query.Get("limit"); raw != "" {
		n, err := strconv.Atoi(raw)
		if err != nil || n < 1 || n > maxLimit {
			writeError(w, http.StatusBadRequest, "invalid_limit", "limit must be an integer from 1 to "+strconv.Itoa(maxLimit))
			return page, false
		}
		page.Limit = n
	}
	if raw := query.Get("before"); raw != "" {
		n, err := strconv.ParseInt(raw, 10, 64)
		if err != nil || n < 1 {
			writeError(w, http.StatusBadRequest, "invalid_before", "before must be the id of an entry, a positive integer")
			return page, false
		}
		page.Before = n
	}
	return page, true
}

// ask is the page to read from the store: one entry more than the page
// holds, which tells whether there is a next page.
func ask(page store.Page) store.Page {
	page.Limit++
	return page
}

// nextPage is the path of the page after one that ended at the entry last,
// with the same size and the same filter, the query parameters besides limit
// and before that picked the list.
func nextPage(r *http.Request, page store.Page, last int64, filter url.Values) *string {
	query := url.Values{"limit": {strconv.Itoa(page.Limit)}, "before": {strconv.FormatInt(last, 10)}}
	for name, values := range filter {
		query[name] = values
	}
	next := r.URL.Path + "?" + query.Encode()
	return &next
}

func (s *Server) storeFailed(w http.ResponseWriter, r *http.Request, msg string, err error) {
	if r.Context().Err() == nil {
		s.log.Error(msg, "err", err)
	}
	writeError(w, http.StatusServiceUnavailable, "store_unavailable", "the data is not available, retry later")
}

// formatTime writes a time in nanoseconds since the epoch as RFC 3339 in UTC.
func formatTime(ns int64) string {
	return time.Unix(0, ns).UTC().Format(time.RFC3339Nano)
}

func notFound(w http.ResponseWriter, _ *http.Request) {
	writeError(w, http.StatusNotFound, "not_found", "no such endpoint")
}

func methodNotAllowed(w http.ResponseWriter, _ *http.Request) {
	w.Header().Set("Allow", http.MethodGet)
	writeError(w, http.StatusMethodNotAllowed, "method_not_allowed", "method not allowed")
}

type errorBody struct {
	Error errorDetail `json:"error"`
}

type errorDetail struct {
	Message string `json:"message"`
	Code    string `json:"code"`
}

func writeError(w http.ResponseWriter, status int, code, msg string) {
	writeJSON(w, status, errorBody{Error: errorDetail{Message: msg, Code: code}})
}

// writeJSON answers with v. A receipt's message goes out as it was posted,
// so <, > and & are not escaped; it and a grant's terms carry text anyone
// could post, so the type is not left for a browser to guess.
func writeJSON(w http.ResponseWriter, status int, v any) {
	w.Header().Set(headerContentType, contentTypeJSON)
	w.Header().Set(headerNoSniff, "nosniff")
	w.WriteHeader(status)
	encoder := json.NewEncoder(w)
	encoder.SetEscapeHTML(false)
	encoder.Encode(v)
}
