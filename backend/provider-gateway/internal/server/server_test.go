package server

import (
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/zelenevn/probono/backend/provider-gateway/internal/pricing"
)

func TestHealthz(t *testing.T) {
	s := New(Config{}, pricing.Table{}, nil, nil, nil, slog.New(slog.DiscardHandler))
	rec := httptest.NewRecorder()
	s.Handler().ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/healthz", nil))
	body, _ := io.ReadAll(rec.Body)
	if rec.Code != http.StatusOK || string(body) != "ok\n" {
		t.Errorf("GET /healthz = %d %q", rec.Code, body)
	}
}
