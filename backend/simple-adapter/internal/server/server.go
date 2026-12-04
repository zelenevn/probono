// Package server serves the OpenAI-compatible chat completions and models
// endpoints and their OpenAPI description.
package server

import (
	"context"
	"crypto/sha256"
	"crypto/subtle"
	_ "embed"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"maps"
	"net/http"
	"slices"
	"strings"
	"time"

	"github.com/zelenevn/probono/backend/simple-adapter/internal/upstream"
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
	codeInvalidRequest      = "invalid_request"
	codeUnauthorized        = "unauthorized"
	codeUpstreamRejected    = "upstream_rejected"
	codeUpstreamRateLimited = "upstream_rate_limited"
	codeUpstreamTimeout     = "upstream_timeout"
	codeUpstreamUnavailable = "upstream_unavailable"
)

// Route is the vendor and vendor model behind a model name callers may request.
type Route struct {
	Vendor string
	Model  string
}

type Config struct {
	Secret       string
	Models       map[string]Route
	MaxTokens    int64
	MaxBodyBytes int64
	Timeout      time.Duration
}

type Server struct {
	cfg        Config
	upstreams  map[string]upstream.Client
	log        *slog.Logger
	secretHash [sha256.Size]byte
	now        func() time.Time
}

// New needs a client in upstreams, keyed by vendor, for every vendor in cfg.Models.
func New(cfg Config, upstreams map[string]upstream.Client, log *slog.Logger) (*Server, error) {
	for name, route := range cfg.Models {
		if upstreams[route.Vendor] == nil {
			return nil, fmt.Errorf("model %q: no client for vendor %q", name, route.Vendor)
		}
	}
	return &Server{
		cfg:        cfg,
		upstreams:  upstreams,
		log:        log,
		secretHash: sha256.Sum256([]byte(cfg.Secret)),
		now:        time.Now,
	}, nil
}

func (s *Server) Handler() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("GET /healthz", s.healthz)
	mux.HandleFunc("POST /v1/chat/completions", s.chatCompletions)
	mux.HandleFunc("GET /v1/models", s.listModels)
	mux.HandleFunc("GET /openapi.json", serveStatic("application/json", openAPISpec))
	mux.HandleFunc("GET /docs", serveStatic("text/html; charset=utf-8", docsPage))
	return mux
}

func (s *Server) healthz(w http.ResponseWriter, _ *http.Request) {
	w.Header().Set("Content-Type", "text/plain; charset=utf-8")
	io.WriteString(w, "ok\n")
}

func serveStatic(contentType string, body []byte) http.HandlerFunc {
	return func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", contentType)
		w.Write(body)
	}
}

func (s *Server) chatCompletions(w http.ResponseWriter, r *http.Request) {
	start := s.now()
	if !s.authorized(r) {
		s.log.Warn("unauthorized request", "remote", r.RemoteAddr)
		writeError(w, http.StatusUnauthorized, codeUnauthorized, "missing or invalid bearer token")
		return
	}

	var req chatRequest
	if status, err := decode(w, r, s.cfg.MaxBodyBytes, &req); err != nil {
		writeError(w, status, codeInvalidRequest, err.Error())
		return
	}
	route, vreq, err := req.toUpstream(s.cfg.Models, s.cfg.MaxTokens)
	if err != nil {
		writeError(w, http.StatusBadRequest, codeInvalidRequest, err.Error())
		return
	}

	ctx, cancel := context.WithTimeout(r.Context(), s.cfg.Timeout)
	defer cancel()
	resp, err := s.upstreams[route.Vendor].Complete(ctx, vreq)
	if err != nil {
		status, code, msg := vendorFailure(err)
		s.log.Error("vendor call failed",
			"model", req.Model, "vendor", route.Vendor, "vendor_model", vreq.Model, "status", status,
			"duration_ms", s.now().Sub(start).Milliseconds(), "err", err)
		writeError(w, status, code, msg)
		return
	}

	s.log.Info("completion",
		"model", req.Model, "vendor", route.Vendor, "vendor_model", resp.Model, "id", resp.ID,
		"finish_reason", resp.FinishReason,
		"prompt_tokens", resp.Usage.PromptTokens, "completion_tokens", resp.Usage.CompletionTokens,
		"duration_ms", s.now().Sub(start).Milliseconds())
	writeJSON(w, http.StatusOK, chatResponse{
		ID:      resp.ID,
		Object:  "chat.completion",
		Created: start.Unix(),
		Model:   resp.Model,
		Choices: []chatChoice{{
			Message:      chatMessage{Role: "assistant", Content: resp.Text},
			FinishReason: string(resp.FinishReason),
		}},
		Usage: chatUsage{
			PromptTokens:            resp.Usage.PromptTokens,
			CompletionTokens:        resp.Usage.CompletionTokens,
			TotalTokens:             resp.Usage.PromptTokens + resp.Usage.CompletionTokens,
			CompletionTokensDetails: completionTokensDetails{ReasoningTokens: resp.Usage.ReasoningTokens},
		},
	})
}

// listModels lists the names callers may request, not the vendor models behind
// them, so an alias stays an alias. It is not logged on success because the
// provider gateway polls it.
func (s *Server) listModels(w http.ResponseWriter, r *http.Request) {
	if !s.authorized(r) {
		s.log.Warn("unauthorized request", "remote", r.RemoteAddr)
		writeError(w, http.StatusUnauthorized, codeUnauthorized, "missing or invalid bearer token")
		return
	}

	data := make([]modelEntry, 0, len(s.cfg.Models))
	for _, name := range slices.Sorted(maps.Keys(s.cfg.Models)) {
		data = append(data, modelEntry{ID: name, Object: "model", OwnedBy: s.cfg.Models[name].Vendor})
	}
	writeJSON(w, http.StatusOK, modelList{Object: "list", Data: data})
}

// authorized compares hashes so the comparison takes the same time whatever
// the token's length.
func (s *Server) authorized(r *http.Request) bool {
	token, ok := strings.CutPrefix(r.Header.Get("Authorization"), "Bearer ")
	if !ok || token == "" {
		return false
	}
	got := sha256.Sum256([]byte(token))
	return subtle.ConstantTimeCompare(got[:], s.secretHash[:]) == 1
}

func decode(w http.ResponseWriter, r *http.Request, limit int64, dst any) (int, error) {
	dec := json.NewDecoder(http.MaxBytesReader(w, r.Body, limit))
	dec.DisallowUnknownFields()
	err := dec.Decode(dst)
	if err == nil && dec.Decode(&struct{}{}) != io.EOF {
		err = errors.New("unexpected data after the JSON object")
	}
	if err == nil {
		return 0, nil
	}
	if maxErr, ok := errors.AsType[*http.MaxBytesError](err); ok {
		return http.StatusRequestEntityTooLarge, fmt.Errorf("request body is larger than %d bytes", maxErr.Limit)
	}
	return http.StatusBadRequest, fmt.Errorf("invalid request body: %v", err)
}

// vendorFailure picks the status and the message the caller sees. The vendor
// error itself is only logged.
func vendorFailure(err error) (status int, code, msg string) {
	kind := upstream.KindUnavailable
	if verr, ok := errors.AsType[*upstream.Error](err); ok {
		kind = verr.Kind
	}
	switch kind {
	case upstream.KindBadRequest:
		return http.StatusBadRequest, codeUpstreamRejected, "the vendor rejected the request"
	case upstream.KindRateLimited:
		return http.StatusTooManyRequests, codeUpstreamRateLimited, "the vendor is rate limiting requests, retry later"
	case upstream.KindTimeout:
		return http.StatusGatewayTimeout, codeUpstreamTimeout, "the vendor did not answer in time"
	default:
		return http.StatusBadGateway, codeUpstreamUnavailable, "the vendor is unavailable"
	}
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

func writeJSON(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	json.NewEncoder(w).Encode(v)
}
