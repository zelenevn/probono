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
	Payments(ctx context.Context, v store.View, page store.Page) ([]store.PaymentRow, error)
	Receipts(ctx context.Context, v store.View, page store.Page) ([]store.ReceiptRow, error)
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
	// CORSOrigins are the origins a browser may read the API from; a single
	// "*" allows any.
	CORSOrigins []string
}

type Server struct {
	cfg       Config
	store     Store
	indexedAt func() time.Time
	log       *slog.Logger
}

// New takes indexedAt from the poller: the time what is stored is complete
// up to, or the zero time before the first full read.
func New(cfg Config, store Store, indexedAt func() time.Time, log *slog.Logger) *Server {
	return &Server{cfg: cfg, store: store, indexedAt: indexedAt, log: log}
}

func (s *Server) Handler() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("GET /healthz", s.healthz)
	mux.HandleFunc("GET /payments", s.listPayments)
	mux.HandleFunc("GET /receipts", s.listReceipts)
	mux.HandleFunc("GET /openapi.json", serveStatic(contentTypeJSON, openAPISpec))
	mux.HandleFunc("GET /docs", serveStatic("text/html; charset=utf-8", docsPage))
	// The bare address is where a person looks first.
	mux.HandleFunc("GET /{$}", func(w http.ResponseWriter, r *http.Request) {
		http.Redirect(w, r, "/docs", http.StatusFound)
	})
	// Without these the catch-all would answer a wrong method with 404.
	for _, path := range []string{"/healthz", "/payments", "/receipts", "/openapi.json", "/docs"} {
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

func (s *Server) view() store.View {
	return store.View{
		Asset:  s.cfg.Asset,
		Topic:  s.cfg.ReceiptTopic,
		Window: s.cfg.ReceiptWindow,
		Lag:    s.cfg.MirrorLag,
	}
}

// listHeader is what every list carries besides its items.
type listHeader struct {
	// Next is the path of the next page, older entries, or null on the last
	// page.
	Next                 *string `json:"next"`
	ReceiptTopic         string  `json:"receiptTopic"`
	ReceiptWindowSeconds int64   `json:"receiptWindowSeconds"`
	// IndexedAt is the time the list is complete up to, or null until the
	// indexer has read every source once.
	IndexedAt *string `json:"indexedAt"`
}

func (s *Server) header(next *string) listHeader {
	h := listHeader{
		Next:                 next,
		ReceiptTopic:         s.cfg.ReceiptTopic,
		ReceiptWindowSeconds: int64(s.cfg.ReceiptWindow / time.Second),
	}
	if at := s.indexedAt(); !at.IsZero() {
		formatted := formatTime(at.UnixNano())
		h.IndexedAt = &formatted
	}
	return h
}

type paymentList struct {
	// Payments are newest first.
	Payments []paymentBody `json:"payments"`
	listHeader
}

type paymentBody struct {
	// ID counts up in the order payments were stored; pages follow it.
	ID int64 `json:"id"`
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

func (s *Server) listPayments(w http.ResponseWriter, r *http.Request) {
	page, ok := readPage(w, r)
	if !ok {
		return
	}
	payments, err := s.store.Payments(r.Context(), s.view(), ask(page))
	if err != nil {
		s.storeFailed(w, r, "listing payments failed", err)
		return
	}
	var next *string
	if len(payments) > page.Limit {
		payments = payments[:page.Limit]
		next = nextPage(r, page, payments[len(payments)-1].ID)
	}

	// An empty list is [], not null.
	list := paymentList{Payments: make([]paymentBody, 0, len(payments)), listHeader: s.header(next)}
	for _, p := range payments {
		body := paymentBody{
			ID:                 p.ID,
			TxID:               p.TxID,
			ConsensusTimestamp: mirror.FormatTimestamp(p.Consensus),
			SettledAt:          formatTime(p.Consensus),
			Payer:              p.Payer,
			Payee:              p.Payee,
			Asset:              p.Asset,
			Amount:             amountBody{Value: strconv.FormatInt(p.Amount, 10), Decimals: s.cfg.Decimals, Symbol: s.cfg.Symbol},
			Status:             p.Status,
		}
		if p.Receipt != nil {
			body.Receipt = &receiptRef{
				Sequence:           p.Receipt.Sequence,
				ConsensusTimestamp: mirror.FormatTimestamp(p.Receipt.Consensus),
				PostedBy:           p.Receipt.PostedBy,
			}
		}
		list.Payments = append(list.Payments, body)
	}
	writeJSON(w, http.StatusOK, list)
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
		next = nextPage(r, page, receipts[len(receipts)-1].ID)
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
// with the same size.
func nextPage(r *http.Request, page store.Page, last int64) *string {
	query := url.Values{"limit": {strconv.Itoa(page.Limit)}, "before": {strconv.FormatInt(last, 10)}}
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
// so <, > and & are not escaped; it carries text anyone could post, so the
// type is not left for a browser to guess.
func writeJSON(w http.ResponseWriter, status int, v any) {
	w.Header().Set(headerContentType, contentTypeJSON)
	w.Header().Set(headerNoSniff, "nosniff")
	w.WriteHeader(status)
	encoder := json.NewEncoder(w)
	encoder.SetEscapeHTML(false)
	encoder.Encode(v)
}
