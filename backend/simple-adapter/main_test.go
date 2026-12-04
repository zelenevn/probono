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

	anthropicoption "github.com/anthropics/anthropic-sdk-go/v2/option"
	openaioption "github.com/openai/openai-go/v3/option"

	"github.com/zelenevn/probono/backend/simple-adapter/internal/config"
)

const (
	anthropicKey = "sk-ant-api03-very-secret-test-key"
	openAIKey    = "sk-proj-very-secret-test-key"
	testSecret   = "adapter-secret-0123456789abcdef0123"
)

// fakeVendor answers with status and body, and checks the key it was sent.
func fakeVendor(t *testing.T, key string, status int, body string, called *bool) *httptest.Server {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		*called = true
		if got := r.Header.Get("Authorization"); got != "Bearer "+key {
			t.Errorf("vendor got Authorization %q", got)
		}
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(status)
		io.WriteString(w, body)
	}))
	t.Cleanup(srv.Close)
	return srv
}

// TestSecretsStayPrivate runs the real handler and adapters against fake
// vendor APIs and checks that neither vendor key nor the adapter secret shows
// up in a response or a log line, on success and on failure.
func TestSecretsStayPrivate(t *testing.T) {
	anthropicOK := `{"id":"msg_1","type":"message","role":"assistant","model":"claude-opus-5-5",
		"content":[{"type":"text","text":"hi"}],"stop_reason":"end_turn","stop_sequence":null,
		"usage":{"input_tokens":5,"output_tokens":3}}`
	openAIOK := `{"id":"chatcmpl-1","object":"chat.completion","created":1,"model":"gpt-5.6-terra",
		"choices":[{"index":0,"message":{"role":"assistant","content":"hi","refusal":null},"finish_reason":"stop"}],
		"usage":{"prompt_tokens":5,"completion_tokens":3,"total_tokens":8}}`
	tests := []struct {
		name       string
		model      string
		auth       string
		apiStatus  int
		apiBody    string
		wantStatus int
	}{
		{"anthropic success", "claude-opus-5-5", "Bearer " + testSecret, 200, anthropicOK, 200},
		{"openai success", "gpt", "Bearer " + testSecret, 200, openAIOK, 200},
		{
			"anthropic rejects the key", "claude-opus-5-5", "Bearer " + testSecret, 401,
			`{"type":"error","error":{"type":"authentication_error","message":"invalid x-api-key"}}`, 502,
		},
		{
			// Echoes the whole key to prove the adapter drops 401 messages.
			"openai rejects the key", "gpt", "Bearer " + testSecret, 401,
			`{"error":{"message":"Incorrect API key provided: ` + openAIKey + `","type":"invalid_request_error","param":null,"code":"invalid_api_key"}}`, 502,
		},
		{"wrong adapter secret, anthropic model", "claude-opus-5-5", "Bearer " + testSecret[:len(testSecret)-1], 200, anthropicOK, 401},
		{"wrong adapter secret, openai model", "gpt", "Bearer " + testSecret[:len(testSecret)-1], 200, openAIOK, 401},
		// No model: the request lists the models instead of running one.
		{"list models", "", "Bearer " + testSecret, 200, anthropicOK, 200},
		{"list models, wrong adapter secret", "", "Bearer " + testSecret[:len(testSecret)-1], 200, anthropicOK, 401},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			var anthropicCalled, openAICalled bool
			anthropicAPI := fakeVendor(t, anthropicKey, tt.apiStatus, tt.apiBody, &anthropicCalled)
			openAIAPI := fakeVendor(t, openAIKey, tt.apiStatus, tt.apiBody, &openAICalled)

			var logs bytes.Buffer
			log := slog.New(slog.NewJSONHandler(&logs, &slog.HandlerOptions{Level: slog.LevelDebug}))
			cfg := config.Config{
				Secret:       testSecret,
				AnthropicKey: anthropicKey,
				OpenAIKey:    openAIKey,
				Models: map[string]config.Model{
					"claude-opus-5-5": {Vendor: config.Anthropic, ID: "claude-opus-5-5"},
					"gpt":             {Vendor: config.OpenAI, ID: "gpt-5.6-terra"},
				},
				MaxTokens:       1000,
				MaxBodyBytes:    4096,
				AnthropicEffort: "low",
				OpenAIEffort:    "low",
				Timeout:         time.Minute,
			}
			h, err := newHandler(cfg, log, vendorOptions{
				anthropic: []anthropicoption.RequestOption{anthropicoption.WithBaseURL(anthropicAPI.URL), anthropicoption.WithMaxRetries(0)},
				openai:    []openaioption.RequestOption{openaioption.WithBaseURL(openAIAPI.URL), openaioption.WithMaxRetries(0)},
			})
			if err != nil {
				t.Fatal(err)
			}

			req := httptest.NewRequest(http.MethodGet, "/v1/models", nil)
			if tt.model != "" {
				req = httptest.NewRequest(http.MethodPost, "/v1/chat/completions", strings.NewReader(
					`{"model":"`+tt.model+`","max_tokens":100,"messages":[{"role":"user","content":"hi"}]}`))
			}
			req.Header.Set("Authorization", tt.auth)
			rec := httptest.NewRecorder()
			h.ServeHTTP(rec, req)

			if rec.Code != tt.wantStatus {
				t.Fatalf("status = %d, want %d, body = %s", rec.Code, tt.wantStatus, rec.Body)
			}
			if tt.wantStatus == http.StatusUnauthorized && (anthropicCalled || openAICalled) {
				t.Error("a vendor was called without a valid adapter secret")
			}
			if tt.model == "" && (anthropicCalled || openAICalled) {
				t.Error("listing the models called a vendor")
			}

			var headers strings.Builder
			rec.Header().Write(&headers)
			for where, text := range map[string]string{
				"response body":    rec.Body.String(),
				"response headers": headers.String(),
				"logs":             logs.String(),
			} {
				for name, secret := range map[string]string{
					"anthropic key":  anthropicKey,
					"openai key":     openAIKey,
					"adapter secret": testSecret,
				} {
					if strings.Contains(text, secret) {
						t.Errorf("%s leaked into %s:\n%s", name, where, text)
					}
				}
			}
		})
	}
}

func TestNewHandlerBuildsOnlyUsedVendors(t *testing.T) {
	cfg := config.Config{
		Secret:       testSecret,
		OpenAIKey:    openAIKey,
		Models:       map[string]config.Model{"gpt": {Vendor: config.OpenAI, ID: "gpt-5.6-terra"}},
		MaxTokens:    1000,
		MaxBodyBytes: 4096,
		OpenAIEffort: config.OmitEffort,
		Timeout:      time.Minute,
	}
	if _, err := newHandler(cfg, slog.New(slog.NewTextHandler(io.Discard, nil)), vendorOptions{}); err != nil {
		t.Fatal(err)
	}
}
