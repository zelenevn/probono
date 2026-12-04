// Package server serves the paid OpenAI-compatible endpoint.
package server

import (
	"context"
	"encoding/json"
	"io"
	"log/slog"
	"net/http"
	"time"

	"github.com/zelenevn/probono/backend/provider-gateway/internal/mirror"
	"github.com/zelenevn/probono/backend/provider-gateway/internal/pricing"
	"github.com/zelenevn/probono/backend/provider-gateway/internal/upstream"
	"github.com/zelenevn/probono/backend/provider-gateway/internal/x402"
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

type Config struct {
	Network, Asset, PayTo, FeePayer string
	PublicURL                       string // for Resource.URL
	MaxTimeoutSeconds               int    // for Requirements.MaxTimeoutSeconds
	MaxBodyBytes                    int64
	UpstreamTimeout, ConfirmTimeout time.Duration
	ModelsRefresh                   time.Duration
}

type Server struct {
	cfg    Config
	prices pricing.Table
	f      Facilitator
	m      Confirmer
	u      Upstream
	log    *slog.Logger
}

func New(cfg Config, prices pricing.Table, f Facilitator, m Confirmer, u Upstream, log *slog.Logger) *Server {
	return &Server{cfg: cfg, prices: prices, f: f, m: m, u: u, log: log}
}

func (s *Server) Handler() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("GET /healthz", s.healthz)
	mux.HandleFunc("GET /v1/models", notImplemented)
	mux.HandleFunc("POST /v1/chat/completions", notImplemented)
	return mux
}

func (s *Server) healthz(w http.ResponseWriter, _ *http.Request) {
	w.Header().Set("Content-Type", "text/plain; charset=utf-8")
	io.WriteString(w, "ok\n")
}

func notImplemented(w http.ResponseWriter, _ *http.Request) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(http.StatusNotImplemented)
	json.NewEncoder(w).Encode(map[string]any{
		"error": map[string]string{"message": "not implemented", "type": "server_error", "code": "not_implemented"},
	})
}
