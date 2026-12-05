// Package server is the auditor's HTTP API.
package server

import (
	"bytes"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"net/http"
	"strconv"
	"strings"

	"github.com/zelenevn/probono/backend/auditor/internal/service"
)

// MaxBodyBytes caps the body of POST /audits: a request and its answer.
const MaxBodyBytes = 4 << 20

type Server struct {
	svc   *service.Service
	token string
	log   *slog.Logger
	// ensAddress, when not empty, is shown in GET /healthz.
	ensAddress string
}

// New returns the API over svc. When token is not empty, POST /audits needs
// it as a bearer token; the GETs are public either way.
func New(svc *service.Service, token string, log *slog.Logger) *Server {
	return &Server{svc: svc, token: token, log: log}
}

// ShowENSAddress makes GET /healthz show the address the auditor writes
// delistings to ENS from, so the operator can fund it and grant it the role.
func (s *Server) ShowENSAddress(address string) {
	s.ensAddress = address
}

func (s *Server) Handler() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("/audits", s.method(http.MethodPost, s.postAudit))
	mux.HandleFunc("/audits/{txId}", s.method(http.MethodGet, s.getAudit))
	mux.HandleFunc("/providers", s.method(http.MethodGet, s.getProviders))
	mux.HandleFunc("/models", s.method(http.MethodGet, s.getModels))
	mux.HandleFunc("/healthz", s.method(http.MethodGet, s.healthz))
	mux.HandleFunc("/", func(w http.ResponseWriter, r *http.Request) {
		writeError(w, http.StatusNotFound, "not_found", "no such path")
	})
	return mux
}

// method answers 405 in the API's error shape for any other method. The GETs
// serve public data to any origin.
func (s *Server) method(method string, next http.HandlerFunc) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if r.Method != method && !(method == http.MethodGet && r.Method == http.MethodHead) {
			w.Header().Set("Allow", method)
			writeError(w, http.StatusMethodNotAllowed, "method_not_allowed", "use "+method)
			return
		}
		if method == http.MethodGet {
			w.Header().Set("Access-Control-Allow-Origin", "*")
		}
		next(w, r)
	}
}

type errorBody struct {
	Error struct {
		Code    string `json:"code"`
		Message string `json:"message"`
	} `json:"error"`
}

func writeError(w http.ResponseWriter, status int, code, message string) {
	var body errorBody
	body.Error.Code, body.Error.Message = code, message
	writeJSON(w, status, body)
}

func writeJSON(w http.ResponseWriter, status int, body any) {
	raw, err := json.Marshal(body)
	if err != nil {
		http.Error(w, `{"error":{"code":"internal_error","message":"the answer could not be written"}}`, http.StatusInternalServerError)
		return
	}
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(status)
	w.Write(append(raw, '\n'))
}

// authorized compares hashes in constant time, so neither the token nor its
// length leaks through timing.
func (s *Server) authorized(r *http.Request) bool {
	if s.token == "" {
		return true
	}
	given, ok := strings.CutPrefix(r.Header.Get("Authorization"), "Bearer ")
	if !ok {
		return false
	}
	want, got := sha256.Sum256([]byte(s.token)), sha256.Sum256([]byte(given))
	return subtle.ConstantTimeCompare(want[:], got[:]) == 1
}

func (s *Server) postAudit(w http.ResponseWriter, r *http.Request) {
	if !s.authorized(r) {
		w.Header().Set("WWW-Authenticate", "Bearer")
		writeError(w, http.StatusUnauthorized, "unauthorized", "POST /audits needs the auditor's bearer token")
		return
	}
	raw, err := io.ReadAll(http.MaxBytesReader(w, r.Body, MaxBodyBytes))
	if err != nil {
		var tooLarge *http.MaxBytesError
		if errors.As(err, &tooLarge) {
			writeError(w, http.StatusRequestEntityTooLarge, "body_too_large", "the body is over "+strconv.Itoa(MaxBodyBytes)+" bytes")
			return
		}
		writeError(w, http.StatusBadRequest, "invalid_body", "the body could not be read")
		return
	}
	var body struct {
		TxID     *string         `json:"txId"`
		Request  json.RawMessage `json:"request"`
		Response *string         `json:"response"`
	}
	decoder := json.NewDecoder(bytes.NewReader(raw))
	decoder.DisallowUnknownFields()
	if err := decoder.Decode(&body); err != nil || decoder.More() {
		writeError(w, http.StatusBadRequest, "invalid_body", "the body must be one JSON object with txId, request and response, and nothing else")
		return
	}
	if body.TxID == nil || body.Request == nil || body.Response == nil {
		writeError(w, http.StatusBadRequest, "invalid_body", "txId, request and response are all required")
		return
	}
	audit, created, err := s.svc.Accept(r.Context(), service.Submission{TxID: *body.TxID, Request: body.Request, Response: *body.Response})
	var refusal *service.Refusal
	switch {
	case errors.As(err, &refusal):
		if refusal.RetryAfter > 0 {
			w.Header().Set("Retry-After", strconv.Itoa(refusal.RetryAfter))
		}
		writeError(w, refusal.Status, refusal.Code, refusal.Message)
		return
	case err != nil:
		s.log.Error("accepting an audit failed", "err", err.Error())
		writeError(w, http.StatusInternalServerError, "internal_error", "the audit could not be accepted")
		return
	}
	status := http.StatusOK
	if created {
		status = http.StatusAccepted
	}
	writeJSON(w, status, map[string]any{"audit": service.View(audit)})
}

// failed answers 500 for a database that could not be read.
func (s *Server) failed(w http.ResponseWriter, what string, err error) {
	s.log.Error(what, "err", err.Error())
	writeError(w, http.StatusInternalServerError, "internal_error", "the auditor's database could not be read")
}

func (s *Server) getAudit(w http.ResponseWriter, r *http.Request) {
	txID := r.PathValue("txId")
	if _, ok := service.NormalizeTxID(txID); !ok {
		writeError(w, http.StatusBadRequest, "invalid_tx_id", "the path must end in a transaction ID in the Mirror Node form, like 0.0.7162784-1796402565-237310203")
		return
	}
	audit, ok, err := s.svc.Audit(r.Context(), txID)
	if err != nil {
		s.failed(w, "reading an audit failed", err)
		return
	}
	if !ok {
		writeError(w, http.StatusNotFound, "audit_not_found", "no audit was accepted for this payment")
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"audit": audit})
}

func (s *Server) getProviders(w http.ResponseWriter, r *http.Request) {
	providers, err := s.svc.Providers(r.Context())
	if err != nil {
		s.failed(w, "reading the providers failed", err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"providers": providers})
}

func (s *Server) getModels(w http.ResponseWriter, r *http.Request) {
	models, err := s.svc.Models(r.Context())
	if err != nil {
		s.failed(w, "reading the models failed", err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"models": models})
}

// healthz is 503 when the database does not answer: the auditor can accept
// and settle nothing then.
func (s *Server) healthz(w http.ResponseWriter, r *http.Request) {
	stats, err := s.svc.Stats(r.Context())
	if err != nil {
		s.log.Error("healthz: the database could not be read", "err", err.Error())
		writeError(w, http.StatusServiceUnavailable, "database_unavailable", "the auditor's database does not answer")
		return
	}
	body := map[string]any{
		"status": "ok", "unsettledAudits": stats.Unsettled, "unpostedMessages": stats.Unposted,
	}
	if s.ensAddress != "" {
		body["ensAddress"] = s.ensAddress
	}
	writeJSON(w, http.StatusOK, body)
}
