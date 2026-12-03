package main

import (
	"bytes"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/anthropics/anthropic-sdk-go/v2/option"

	"github.com/zelenevn/probono/backend/vendor-gateway/internal/config"
)

const (
	testKey    = "sk-ant-api03-very-secret-test-key"
	testSecret = "gateway-secret-0123456789abcdef0123"
)

// TestSecretsStayPrivate runs the real handler and adapter against a fake
// Anthropic API and checks that neither the vendor key nor the gateway secret
// shows up in a response or a log line, on success and on failure.
func TestSecretsStayPrivate(t *testing.T) {
	tests := []struct {
		name       string
		auth       string
		apiStatus  int
		apiBody    string
		wantStatus int
	}{
		{
			name:      "success",
			auth:      "Bearer " + testSecret,
			apiStatus: 200,
			apiBody: `{"id":"msg_1","type":"message","role":"assistant","model":"claude-opus-5-5",
				"content":[{"type":"text","text":"hi"}],"stop_reason":"end_turn","stop_sequence":null,
				"usage":{"input_tokens":5,"output_tokens":3}}`,
			wantStatus: 200,
		},
		{
			name:       "vendor rejects the key",
			auth:       "Bearer " + testSecret,
			apiStatus:  401,
			apiBody:    `{"type":"error","error":{"type":"authentication_error","message":"invalid x-api-key"}}`,
			wantStatus: 502,
		},
		{
			name:       "wrong gateway secret",
			auth:       "Bearer " + testSecret[:len(testSecret)-1],
			wantStatus: 401,
		},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			var called bool
			api := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				called = true
				if got := r.Header.Get("Authorization"); got != "Bearer "+testKey {
					t.Errorf("vendor got Authorization %q", got)
				}
				w.Header().Set("Content-Type", "application/json")
				w.WriteHeader(tt.apiStatus)
				io.WriteString(w, tt.apiBody)
			}))
			defer api.Close()

			var logs bytes.Buffer
			log := slog.New(slog.NewJSONHandler(&logs, &slog.HandlerOptions{Level: slog.LevelDebug}))
			cfg := config.Config{
				Secret:       testSecret,
				AnthropicKey: testKey,
				Models:       map[string]string{"claude-opus-5-5": "claude-opus-5-5"},
				MaxTokens:    1000,
				MaxBodyBytes: 4096,
				Effort:       "low",
				Timeout:      time.Minute,
			}
			h := newHandler(cfg, log, option.WithBaseURL(api.URL), option.WithMaxRetries(0))

			req := httptest.NewRequest(http.MethodPost, "/v1/chat/completions", strings.NewReader(
				`{"model":"claude-opus-5-5","max_tokens":100,"messages":[{"role":"user","content":"hi"}]}`))
			req.Header.Set("Authorization", tt.auth)
			rec := httptest.NewRecorder()
			h.ServeHTTP(rec, req)

			if rec.Code != tt.wantStatus {
				t.Fatalf("status = %d, want %d, body = %s", rec.Code, tt.wantStatus, rec.Body)
			}
			if tt.wantStatus == http.StatusUnauthorized && called {
				t.Error("vendor was called without a valid gateway secret")
			}

			var headers strings.Builder
			rec.Header().Write(&headers)
			for where, text := range map[string]string{
				"response body":    rec.Body.String(),
				"response headers": headers.String(),
				"logs":             logs.String(),
			} {
				for name, secret := range map[string]string{"vendor key": testKey, "gateway secret": testSecret} {
					if strings.Contains(text, secret) {
						t.Errorf("%s leaked into %s:\n%s", name, where, text)
					}
				}
			}
		})
	}
}
