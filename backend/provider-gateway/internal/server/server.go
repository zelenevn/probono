// Package server serves the paid OpenAI-compatible endpoint and its OpenAPI
// description.
package server

import (
	"context"
	"crypto/sha256"
	_ "embed"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/zelenevn/probono/backend/provider-gateway/internal/mirror"
	"github.com/zelenevn/probono/backend/provider-gateway/internal/pricing"
	"github.com/zelenevn/probono/backend/provider-gateway/internal/receipt"
	"github.com/zelenevn/probono/backend/provider-gateway/internal/upstream"
	"github.com/zelenevn/probono/backend/provider-gateway/internal/x402"
)

// openAPISpec describes the endpoints below; docsPage renders it with Swagger UI.
var (
	//go:embed openapi.json
	openAPISpec []byte
	//go:embed docs.html
	docsPage []byte
)

// Error codes in error responses. openapi.json lists the same set.
const (
	codeInvalidRequest         = "invalid_request"
	codeBodyTooLarge           = "body_too_large"
	codeModelNotFound          = "model_not_found"
	codeNotFound               = "not_found"
	codeMethodNotAllowed       = "method_not_allowed"
	codePaymentReplayed        = "payment_replayed"
	codeFacilitatorUnavailable = "facilitator_unavailable"
	codeUpstreamUnavailable    = "upstream_unavailable"
	codeUpstreamTimeout        = "upstream_timeout"
	codeOverloaded             = "overloaded"
	codeInternal               = "internal_error"
)

// Error types, in OpenAI's vocabulary.
const (
	typeInvalidRequest = "invalid_request_error"
	typeNotFound       = "not_found_error"
	typeAPI            = "api_error"
)

// Values of Required.Error on a 402; openapi.json lists the same set. A
// facilitator's own reason is only logged.
const (
	reasonPaymentRequired = "payment_required"
	reasonInvalidPayment  = "invalid_payment"
	reasonMismatch        = "payment_requirements_mismatch"
	reasonVerifyRejected  = "payment_verification_failed"
	reasonSettleRejected  = "payment_settlement_failed"
)

const (
	chatPath            = "/v1/chat/completions"
	resourceDescription = "OpenAI-compatible chat completion"
	contentTypeJSON     = "application/json"
	headerContentType   = "Content-Type"
	headerCacheControl  = "Cache-Control"
	headerNoSniff       = "X-Content-Type-Options"
)

const (
	// facilitatorTimeout bounds one /verify or /settle call.
	facilitatorTimeout = 30 * time.Second
	// modelsTimeout bounds one refresh of the model list.
	modelsTimeout = 10 * time.Second
	// modelsRetry is how long a failed refresh is not repeated, so a dead
	// upstream is not called once per incoming request.
	modelsRetry = 5 * time.Second

	// A new payment's valid start may lead the gateway clock by up to a minute.
	txMaxAhead = time.Minute
	// Allow clock skew when comparing consensus time with the settlement attempt.
	consensusSkew = 30 * time.Second

	// maxLogValue caps caller- or peer-supplied strings in a log line and in
	// the PAYMENT-RESPONSE header.
	maxLogValue = 128
	maxLogError = 512
)

type Facilitator interface {
	Verify(ctx context.Context, p x402.Payload, r x402.Requirements) (x402.VerifyResult, error)
	Settle(ctx context.Context, p x402.Payload, r x402.Requirements) (x402.SettleResult, error)
}

type Confirmer interface {
	Confirm(ctx context.Context, want mirror.Expect) error
}

type Upstream interface {
	Models(ctx context.Context) ([]upstream.Model, error)
	ChatCompletions(ctx context.Context, body []byte) (upstream.Result, error)
}

// Receipts takes the receipt of a served call. It must not block on the
// network: the caller is waiting for its answer.
type Receipts interface {
	Record(call receipt.Call) error
}

type Config struct {
	Network, Asset, PayTo, FeePayer string
	PublicURL                       string // for Resource.URL
	MaxTimeoutSeconds               int    // for Requirements.MaxTimeoutSeconds
	MaxBodyBytes                    int64
	UpstreamTimeout, ConfirmTimeout time.Duration
	ModelsRefresh                   time.Duration
	// MaxInFlight caps the paid requests being verified, run and settled at
	// once; zero means no cap. Each one can hold a whole upstream answer.
	MaxInFlight int
}

type Server struct {
	cfg    Config
	prices pricing.Table
	f      Facilitator
	m      Confirmer
	u      Upstream
	log    *slog.Logger
	now    func() time.Time
	// receipts is nil when the gateway posts no receipts.
	receipts Receipts
	calls    *completionWorker

	catalog catalog
	// slots is nil without a cap; otherwise a paid request holds one token.
	slots chan struct{}
}

func New(cfg Config, prices pricing.Table, f Facilitator, m Confirmer, u Upstream, log *slog.Logger) *Server {
	var slots chan struct{}
	if cfg.MaxInFlight > 0 {
		slots = make(chan struct{}, cfg.MaxInFlight)
	}
	return &Server{
		slots: slots,
		cfg:   cfg, prices: prices, f: f, m: m, u: u, log: log,
		now: time.Now,
	}
}

// PostReceipts makes the server hand a receipt to r for every call it serves.
// Call it before Handler.
func (s *Server) PostReceipts(r Receipts) {
	s.receipts = r
}

func (s *Server) Handler() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("GET /healthz", s.healthz)
	mux.HandleFunc("GET /v1/models", s.models)
	mux.HandleFunc("POST "+chatPath, s.chatCompletions)
	mux.HandleFunc("GET /openapi.json", serveStatic(contentTypeJSON, openAPISpec))
	mux.HandleFunc("GET /docs", serveStatic("text/html; charset=utf-8", docsPage))
	// Without these the catch-all would answer a wrong method with 404.
	mux.HandleFunc("/healthz", methodNotAllowed(http.MethodGet))
	mux.HandleFunc("/v1/models", methodNotAllowed(http.MethodGet))
	mux.HandleFunc(chatPath, methodNotAllowed(http.MethodPost))
	mux.HandleFunc("/openapi.json", methodNotAllowed(http.MethodGet))
	mux.HandleFunc("/docs", methodNotAllowed(http.MethodGet))
	mux.HandleFunc("/", notFound)
	return mux
}

func serveStatic(contentType string, body []byte) http.HandlerFunc {
	return func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set(headerContentType, contentType)
		w.Header().Set(headerNoSniff, "nosniff")
		w.Write(body)
	}
}

func (s *Server) healthz(w http.ResponseWriter, _ *http.Request) {
	w.Header().Set(headerContentType, "text/plain; charset=utf-8")
	io.WriteString(w, "ok\n")
}

func notFound(w http.ResponseWriter, _ *http.Request) {
	writeError(w, http.StatusNotFound, typeNotFound, codeNotFound, "no such endpoint")
}

func methodNotAllowed(allow string) http.HandlerFunc {
	return func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Allow", allow)
		writeError(w, http.StatusMethodNotAllowed, typeInvalidRequest, codeMethodNotAllowed, "method not allowed")
	}
}

type modelList struct {
	Object string           `json:"object"`
	Data   []upstream.Model `json:"data"`
}

func (s *Server) models(w http.ResponseWriter, r *http.Request) {
	listed, _, ok := s.listedModels(r.Context())
	if !ok {
		writeError(w, http.StatusBadGateway, typeAPI, codeUpstreamUnavailable, "the model list is not available, retry later")
		return
	}
	data := make([]upstream.Model, 0, len(listed))
	for _, m := range listed {
		if s.prices.Sells(m.ID) {
			data = append(data, m)
		}
	}
	writeJSON(w, http.StatusOK, modelList{Object: "list", Data: data})
}

// catalog is the cached copy of the upstream's model list.
type catalog struct {
	mu         sync.Mutex
	loaded     bool
	models     []upstream.Model
	ids        map[string]struct{}
	next       time.Time     // when the next refresh is due
	refreshing chan struct{} // closed when the refresh in flight ends
}

// listedModels returns the cached list, refreshing it first when it is due.
// Only one refresh runs at a time: meanwhile other requests get the stale
// copy, or wait if nothing was loaded yet. ok is false when no copy exists.
func (s *Server) listedModels(ctx context.Context) (models []upstream.Model, ids map[string]struct{}, ok bool) {
	c := &s.catalog
	c.mu.Lock()
	if ch := c.refreshing; ch != nil {
		if !c.loaded {
			c.mu.Unlock()
			select {
			case <-ch:
			case <-ctx.Done():
				return nil, nil, false
			}
			c.mu.Lock()
		}
		defer c.mu.Unlock()
		return c.models, c.ids, c.loaded
	}
	if s.now().Before(c.next) {
		defer c.mu.Unlock()
		return c.models, c.ids, c.loaded
	}
	ch := make(chan struct{})
	c.refreshing = ch
	c.mu.Unlock()

	var fresh []upstream.Model
	err := errors.New("model list refresh did not finish")
	// Deferred so that a panicking upstream client cannot leave the refresh
	// marked as in flight for ever.
	defer func() {
		now := s.now()
		c.mu.Lock()
		defer c.mu.Unlock()
		c.refreshing = nil
		close(ch)
		if err != nil {
			c.next = now.Add(min(modelsRetry, max(s.cfg.ModelsRefresh, 0)))
			s.log.Warn("model list refresh failed", "stale_copy", c.loaded, "err", clip(err.Error(), maxLogError))
		} else {
			c.models = fresh
			c.ids = make(map[string]struct{}, len(fresh))
			for _, m := range fresh {
				c.ids[m.ID] = struct{}{}
			}
			c.loaded = true
			c.next = now.Add(s.cfg.ModelsRefresh)
		}
		models, ids, ok = c.models, c.ids, c.loaded
	}()
	// Detached from the caller: its cancellation must not fail a refresh that
	// other requests are waiting for.
	rctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), modelsTimeout)
	defer cancel()
	fresh, err = s.u.Models(rctx)
	return
}

// parseTxID reads "<shard.realm.num>@<seconds.nanos>". key is rebuilt from the
// parsed numbers, so two spellings of one transaction share a key.
func parseTxID(id string) (key string, validStart int64, ok bool) {
	account, start, found := strings.Cut(id, "@")
	if !found {
		return "", 0, false
	}
	parts := strings.Split(account, ".")
	seconds, nanos, found := strings.Cut(start, ".")
	if len(parts) != 3 || !found || len(nanos) > 9 {
		return "", 0, false
	}
	var n [5]uint64
	for i, digits := range append(parts, seconds, nanos) {
		if !isDigits(digits) {
			return "", 0, false
		}
		// The Mirror Node client refuses leading zeros in every part but the
		// nanos; refuse them here too, before anything is recorded.
		if i < 4 && len(digits) > 1 && digits[0] == '0' {
			return "", 0, false
		}
		v, err := strconv.ParseUint(digits, 10, 63)
		if err != nil {
			return "", 0, false
		}
		n[i] = v
	}
	return fmt.Sprintf("%d.%d.%d@%d.%09d", n[0], n[1], n[2], n[3], n[4]), int64(n[3]), true
}

func isDigits(s string) bool {
	if s == "" {
		return false
	}
	for i := 0; i < len(s); i++ {
		if s[i] < '0' || s[i] > '9' {
			return false
		}
	}
	return true
}

// exchange is one chat request: where its response and its log line are built.
type exchange struct {
	s       *Server
	w       http.ResponseWriter
	start   time.Time
	level   slog.Level
	outcome string
	status  int
	attrs   []any
}

func (x *exchange) add(key string, value any) {
	x.attrs = append(x.attrs, key, value)
}

func (x *exchange) addErr(err error) {
	x.add("err", clip(err.Error(), maxLogError))
}

func (x *exchange) done(level slog.Level, outcome string, status int) {
	x.level, x.outcome, x.status = level, outcome, status
}

func (x *exchange) fail(level slog.Level, outcome string, status int, typ, code, msg string) {
	x.done(level, outcome, status)
	writeError(x.w, status, typ, code, msg)
}

// paymentRequired answers 402 with the price in the header and in the body.
func (x *exchange) paymentRequired(level slog.Level, outcome string, want x402.Requirements, reason string) {
	required := x402.Required{
		X402Version: x402.Version,
		Error:       reason,
		Resource: x402.Resource{
			URL:         x.s.cfg.PublicURL + chatPath,
			Description: resourceDescription,
			MimeType:    contentTypeJSON,
		},
		Accepts: []x402.Requirements{want},
	}
	header, err := x402.EncodeHeader(required)
	if err != nil {
		x.addErr(err)
		x.fail(slog.LevelError, "internal_error", http.StatusInternalServerError, typeAPI, codeInternal, "internal error")
		return
	}
	x.done(level, outcome, http.StatusPaymentRequired)
	x.w.Header().Set(x402.HeaderRequired, header)
	x.w.Header().Set(headerCacheControl, "no-store")
	writeJSON(x.w, http.StatusPaymentRequired, required)
}

func (x *exchange) emit() {
	attrs := append([]any{"outcome", x.outcome, "status", x.status}, x.attrs...)
	attrs = append(attrs, "duration_ms", x.s.now().Sub(x.start).Milliseconds())
	x.s.log.Log(context.Background(), x.level, "chat completion", attrs...)
}

func (s *Server) requirements(amount string) x402.Requirements {
	return x402.Requirements{
		Scheme:            "exact",
		Network:           s.cfg.Network,
		Asset:             s.cfg.Asset,
		Amount:            amount,
		PayTo:             s.cfg.PayTo,
		MaxTimeoutSeconds: s.cfg.MaxTimeoutSeconds,
		Extra:             map[string]any{"feePayer": s.cfg.FeePayer},
	}
}

func (s *Server) chatCompletions(w http.ResponseWriter, r *http.Request) {
	// The outcome set here is what the log shows if the handler panics.
	x := &exchange{s: s, w: w, start: s.now(), level: slog.LevelError, outcome: "aborted"}
	defer x.emit()
	s.serveChat(x, r)
}

func (s *Server) serveChat(x *exchange, r *http.Request) {
	body, err := io.ReadAll(http.MaxBytesReader(x.w, r.Body, s.cfg.MaxBodyBytes))
	if err != nil {
		if _, tooLarge := errors.AsType[*http.MaxBytesError](err); tooLarge {
			x.fail(slog.LevelInfo, "body_too_large", http.StatusRequestEntityTooLarge, typeInvalidRequest, codeBodyTooLarge, "request body is too large")
			return
		}
		x.fail(slog.LevelInfo, "body_unreadable", http.StatusBadRequest, typeInvalidRequest, codeInvalidRequest, "request body could not be read")
		return
	}
	headers := r.Header.Values(x402.HeaderSignature)
	hasPayment := len(headers) != 0 && (len(headers) != 1 || headers[0] != "")
	var payload x402.Payload
	var id, fingerprint string
	var expires time.Time
	var validStart int64
	var paymentErr error
	if hasPayment {
		x.w.Header().Set(headerCacheControl, "no-store")
		payload, paymentErr = readPayment(headers)
		if paymentErr == nil {
			id, expires, paymentErr = payload.TransferID()
			if paymentErr == nil {
				var ok bool
				id, validStart, ok = parseTxID(id)
				if !ok {
					paymentErr = errors.New("payment transaction ID is invalid")
				}
			}
		}
		if paymentErr == nil && s.calls != nil {
			fingerprint = payload.Fingerprint()
			key := completionKey(payload.Accepted.Network, id)
			if s.loadCompletion(x, key, fingerprint, body) {
				return
			}
		}
	}
	if s.loadLegacyCompletion(x, r.Header.Values("Idempotency-Key"), body) {
		return
	}
	if len(body) == 0 && hasPayment {
		if paymentErr != nil {
			x.fail(slog.LevelInfo, "invalid_payment", http.StatusBadRequest, typeInvalidRequest, codeInvalidRequest, "a valid PAYMENT-SIGNATURE is required to retrieve a completion")
		} else if s.calls == nil {
			x.fail(slog.LevelError, "completion_store_unavailable", http.StatusServiceUnavailable, typeAPI, codeInternal, "completion storage is unavailable")
		} else {
			x.fail(slog.LevelInfo, "completion_not_found", http.StatusNotFound, typeNotFound, codeNotFound, "no completion was found for this payment")
		}
		return
	}

	req, err := pricing.Inspect(body)
	if err != nil {
		// Inspect's messages are fixed and never quote the body.
		x.fail(slog.LevelInfo, "invalid_request", http.StatusBadRequest, typeInvalidRequest, codeInvalidRequest, err.Error())
		return
	}
	x.add("model", clip(req.Model, maxLogValue))

	_, listed, ok := s.listedModels(r.Context())
	if !ok {
		x.fail(slog.LevelError, "models_unavailable", http.StatusBadGateway, typeAPI, codeUpstreamUnavailable, "the model list is not available, retry later")
		return
	}
	// One answer for unlisted and for unpriced, so neither can be probed.
	const unknownModel = "the model does not exist or is not sold here"
	if _, isListed := listed[req.Model]; !isListed || !s.prices.Sells(req.Model) {
		x.fail(slog.LevelInfo, "unknown_model", http.StatusNotFound, typeNotFound, codeModelNotFound, unknownModel)
		return
	}
	quote, err := s.prices.Quote(req, body)
	switch {
	case err == nil:
	case errors.Is(err, pricing.ErrUnknownModel):
		x.fail(slog.LevelInfo, "unknown_model", http.StatusNotFound, typeNotFound, codeModelNotFound, unknownModel)
		return
	case errors.Is(err, pricing.ErrMultiple):
		x.fail(slog.LevelInfo, "invalid_request", http.StatusBadRequest, typeInvalidRequest, codeInvalidRequest, "n above 1 is not supported")
		return
	case errors.Is(err, pricing.ErrTooLarge):
		x.fail(slog.LevelInfo, "invalid_request", http.StatusBadRequest, typeInvalidRequest, codeInvalidRequest, "the output limit is above the largest one sold for this model")
		return
	default:
		x.fail(slog.LevelInfo, "invalid_request", http.StatusBadRequest, typeInvalidRequest, codeInvalidRequest, "the request cannot be priced")
		return
	}
	x.add("amount", quote.Amount)
	want := s.requirements(quote.Amount)

	if !hasPayment {
		x.paymentRequired(slog.LevelInfo, "payment_required", want, reasonPaymentRequired)
		return
	}
	if payload.X402Version == x402.Version && !want.Matches(payload.Accepted) {
		x.paymentRequired(slog.LevelInfo, "payment_mismatch", want, reasonMismatch)
		return
	}
	now := s.now()
	if paymentErr != nil || !expires.After(now) || validStart > now.Add(txMaxAhead).Unix() {
		if paymentErr != nil {
			x.addErr(paymentErr)
		}
		x.paymentRequired(slog.LevelInfo, "invalid_payment", want, reasonInvalidPayment)
		return
	}
	if s.calls == nil {
		x.fail(slog.LevelError, "completion_store_unavailable", http.StatusServiceUnavailable, typeAPI, codeInternal, "completion storage is unavailable")
		return
	}

	if s.slots != nil {
		select {
		case s.slots <- struct{}{}:
			defer func() { <-s.slots }()
		default:
			x.w.Header().Set("Retry-After", "5")
			x.fail(slog.LevelWarn, "overloaded", http.StatusServiceUnavailable, typeAPI, codeOverloaded, "too many paid requests in progress, retry with the same payment")
			return
		}
	}

	x.add("payment", clip(fingerprint, 12))

	vctx, cancel := context.WithTimeout(r.Context(), facilitatorTimeout)
	verified, err := s.f.Verify(vctx, payload, want)
	cancel()
	if err != nil {
		x.addErr(err)
		if r.Context().Err() != nil {
			x.fail(slog.LevelInfo, "client_gone", http.StatusBadGateway, typeAPI, codeFacilitatorUnavailable, "the request was cancelled")
			return
		}
		x.fail(slog.LevelError, "verify_failed", http.StatusBadGateway, typeAPI, codeFacilitatorUnavailable, "the payment could not be verified, retry later")
		return
	}
	if verified.Payer != "" {
		x.add("payer", clip(verified.Payer, maxLogValue))
	}
	if !verified.IsValid {
		x.add("reason", clip(verified.InvalidReason, maxLogValue))
		x.paymentRequired(slog.LevelInfo, "verify_rejected", want, reasonVerifyRejected)
		return
	}

	s.admitCompletion(x, completionKey(want.Network, id), &completionCall{
		State: callPrepared, RequestHash: sha256.Sum256(body), Transaction: id, Expires: expires,
		PaymentFingerprint: fingerprint, Requirements: want, Payment: &payload, Payer: verified.Payer,
		Model: req.Model, Request: body, Forwarded: quote.Body,
	})
}

func readPayment(headers []string) (x402.Payload, error) {
	if len(headers) != 1 {
		return x402.Payload{}, errors.New("exactly one PAYMENT-SIGNATURE is required")
	}
	return x402.DecodePayload(headers[0])
}

// paymentResponse encodes the PAYMENT-RESPONSE header from the fields a caller
// needs. The facilitator's free-text fields stay out, and so does a value too
// long to be an account, a network or a transaction ID.
func paymentResponse(settled x402.SettleResult) (string, bool) {
	if len(settled.Transaction) > maxLogValue || len(settled.Payer) > maxLogValue || len(settled.Network) > maxLogValue {
		return "", false
	}
	header, err := x402.EncodeHeader(x402.SettleResult{
		Success:     settled.Success,
		Payer:       settled.Payer,
		Transaction: settled.Transaction,
		Network:     settled.Network,
	})
	return header, err == nil
}

// writeUpstream sends the upstream's status, content type and body, and none
// of its other headers.
func writeUpstream(w http.ResponseWriter, answer upstream.Result) {
	contentType := answer.ContentType
	if contentType == "" {
		contentType = contentTypeJSON
	}
	w.Header().Set(headerContentType, contentType)
	w.Header().Set(headerNoSniff, "nosniff")
	w.WriteHeader(answer.Status)
	w.Write(answer.Body)
}

func clip(s string, limit int) string {
	if len(s) > limit {
		return s[:limit]
	}
	return s
}

type errorBody struct {
	Error errorDetail `json:"error"`
}

type errorDetail struct {
	Message string `json:"message"`
	Type    string `json:"type"`
	Code    string `json:"code"`
}

func writeError(w http.ResponseWriter, status int, typ, code, msg string) {
	writeJSON(w, status, errorBody{Error: errorDetail{Message: msg, Type: typ, Code: code}})
}

func writeJSON(w http.ResponseWriter, status int, v any) {
	w.Header().Set(headerContentType, contentTypeJSON)
	w.WriteHeader(status)
	json.NewEncoder(w).Encode(v)
}
