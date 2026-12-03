package openai

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"reflect"
	"strings"
	"testing"
	"time"

	"github.com/openai/openai-go/v3/option"

	"github.com/zelenevn/probono/backend/vendor-adapter/internal/upstream"
)

const testKey = "sk-proj-test-key"

// fakeAPI answers every request with status and body, and keeps the last
// request it saw.
type fakeAPI struct {
	status int
	body   string
	delay  time.Duration

	path   string
	header http.Header
	req    map[string]any
}

func (f *fakeAPI) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	f.path = r.URL.Path
	f.header = r.Header.Clone()
	raw, _ := io.ReadAll(r.Body)
	f.req = nil
	json.Unmarshal(raw, &f.req)
	if f.delay > 0 {
		select {
		case <-time.After(f.delay):
		case <-r.Context().Done():
			return
		}
	}
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(f.status)
	io.WriteString(w, f.body)
}

func newClient(t *testing.T, api *fakeAPI, effort string) *Client {
	t.Helper()
	srv := httptest.NewServer(api)
	t.Cleanup(srv.Close)
	return New(testKey, effort, option.WithBaseURL(srv.URL+"/v1/"), option.WithMaxRetries(0))
}

func completion(finishReason, message string) string {
	return `{"id":"chatcmpl-1","object":"chat.completion","created":1764800000,"model":"gpt-5.5-2026-04-23",
		"choices":[{"index":0,"message":` + message + `,"finish_reason":"` + finishReason + `"}],
		"usage":{"prompt_tokens":12,"completion_tokens":40,"total_tokens":52,
		"prompt_tokens_details":{"cached_tokens":4},"completion_tokens_details":{"reasoning_tokens":15}}}`
}

var simpleRequest = upstream.Request{
	Model:     "gpt-5.5",
	Messages:  []upstream.Message{{Role: upstream.RoleUser, Content: "hi"}},
	MaxTokens: 64,
}

func TestCompleteRequest(t *testing.T) {
	api := &fakeAPI{status: 200, body: completion("stop", `{"role":"assistant","content":"ok","refusal":null}`)}
	seed, temp := int64(7), 0.0
	_, err := newClient(t, api, "low").Complete(context.Background(), upstream.Request{
		Model:  "gpt-5.5",
		System: "Be brief.",
		Messages: []upstream.Message{
			{Role: upstream.RoleUser, Content: "hi"},
			{Role: upstream.RoleAssistant, Content: "hello"},
			{Role: upstream.RoleUser, Content: "again"},
		},
		MaxTokens:   256,
		Seed:        &seed,
		Temperature: &temp,
	})
	if err != nil {
		t.Fatal(err)
	}

	if api.path != "/v1/chat/completions" {
		t.Errorf("path = %q", api.path)
	}
	if got := api.header.Get("Authorization"); got != "Bearer "+testKey {
		t.Errorf("Authorization = %q", got)
	}
	want := map[string]any{
		"model":                 "gpt-5.5",
		"max_completion_tokens": 256.0,
		"seed":                  7.0,
		"reasoning_effort":      "low",
		"messages": []any{
			map[string]any{"role": "developer", "content": "Be brief."},
			map[string]any{"role": "user", "content": "hi"},
			map[string]any{"role": "assistant", "content": "hello"},
			map[string]any{"role": "user", "content": "again"},
		},
	}
	if !reflect.DeepEqual(api.req, want) {
		got, _ := json.MarshalIndent(api.req, "", "  ")
		t.Errorf("request body =\n%s", got)
	}
}

func TestCompleteOptionalFields(t *testing.T) {
	api := &fakeAPI{status: 200, body: completion("stop", `{"role":"assistant","content":"ok","refusal":null}`)}
	if _, err := newClient(t, api, "").Complete(context.Background(), simpleRequest); err != nil {
		t.Fatal(err)
	}
	for _, field := range []string{"seed", "temperature", "reasoning_effort", "max_tokens", "store", "n"} {
		if v, ok := api.req[field]; ok {
			t.Errorf("%s sent: %v", field, v)
		}
	}
	if msgs := api.req["messages"].([]any); len(msgs) != 1 {
		t.Errorf("messages = %v, want only the user message", msgs)
	}
}

func TestCompleteResponse(t *testing.T) {
	tests := []struct {
		name         string
		finishReason string
		message      string
		wantText     string
		wantFinish   upstream.FinishReason
	}{
		{"stop", "stop", `{"role":"assistant","content":"Hello.","refusal":null}`, "Hello.", upstream.FinishStop},
		{"length", "length", `{"role":"assistant","content":"Hel","refusal":null}`, "Hel", upstream.FinishLength},
		{"content filter", "content_filter", `{"role":"assistant","content":"","refusal":null}`, "", upstream.FinishContentFilter},
		{"refusal", "stop", `{"role":"assistant","content":null,"refusal":"I can't help with that."}`, "I can't help with that.", upstream.FinishContentFilter},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			api := &fakeAPI{status: 200, body: completion(tt.finishReason, tt.message)}
			got, err := newClient(t, api, "low").Complete(context.Background(), simpleRequest)
			if err != nil {
				t.Fatal(err)
			}
			want := upstream.Response{
				ID:           "chatcmpl-1",
				Model:        "gpt-5.5-2026-04-23",
				Text:         tt.wantText,
				FinishReason: tt.wantFinish,
				Usage:        upstream.Usage{PromptTokens: 12, CompletionTokens: 40, ReasoningTokens: 15},
			}
			if got != want {
				t.Errorf("got %+v, want %+v", got, want)
			}
		})
	}
}

func TestCompleteNoChoices(t *testing.T) {
	api := &fakeAPI{status: 200, body: `{"id":"chatcmpl-1","object":"chat.completion","created":1,"model":"gpt-5.5","choices":[]}`}
	_, err := newClient(t, api, "low").Complete(context.Background(), simpleRequest)
	if verr, ok := errors.AsType[*upstream.Error](err); !ok || verr.Kind != upstream.KindUnavailable {
		t.Fatalf("err = %v, want unavailable", err)
	}
}

func TestCompleteErrors(t *testing.T) {
	errBody := func(typ, code, msg string) string {
		return `{"error":{"message":"` + msg + `","type":"` + typ + `","param":null,"code":"` + code + `"}}`
	}
	tests := []struct {
		status int
		body   string
		want   upstream.Kind
	}{
		{400, errBody("invalid_request_error", "unsupported_value", "Unsupported value: 'temperature'"), upstream.KindBadRequest},
		{413, errBody("invalid_request_error", "", "too large"), upstream.KindBadRequest},
		{429, errBody("requests", "rate_limit_exceeded", "slow down"), upstream.KindRateLimited},
		{429, errBody("requests", "", "Rate limit reached"), upstream.KindRateLimited},
		{429, errBody("insufficient_quota", "credit_balance_exhausted", "Your credit balance is depleted"), upstream.KindUnavailable},
		{429, errBody("insufficient_quota", "insufficient_quota", "You exceeded your current quota"), upstream.KindUnavailable},
		{429, errBody("invalid_request_error", "project_spend_limit_exceeded", "Project spend limit reached"), upstream.KindUnavailable},
		{401, errBody("invalid_request_error", "invalid_api_key", "Incorrect API key provided: sk-proj-****-key"), upstream.KindUnavailable},
		{404, errBody("invalid_request_error", "model_not_found", "The model does not exist"), upstream.KindUnavailable},
		{500, errBody("server_error", "", "oops"), upstream.KindUnavailable},
	}
	for _, tt := range tests {
		api := &fakeAPI{status: tt.status, body: tt.body}
		_, err := newClient(t, api, "low").Complete(context.Background(), simpleRequest)
		verr, ok := errors.AsType[*upstream.Error](err)
		if !ok || verr.Kind != tt.want {
			t.Errorf("status %d: err = %v, want kind %d", tt.status, err, tt.want)
			continue
		}
		if tt.status == http.StatusUnauthorized {
			if strings.Contains(err.Error(), "sk-proj") {
				t.Errorf("401 detail kept in the error: %v", err)
			}
		} else if !strings.Contains(err.Error(), "code=") {
			t.Errorf("status %d: error lost the vendor details: %v", tt.status, err)
		}
	}
}

func TestCompleteTimeout(t *testing.T) {
	api := &fakeAPI{status: 200, body: completion("stop", `{"role":"assistant","content":"late"}`), delay: 5 * time.Second}
	ctx, cancel := context.WithTimeout(context.Background(), 50*time.Millisecond)
	defer cancel()
	_, err := newClient(t, api, "low").Complete(ctx, simpleRequest)
	if verr, ok := errors.AsType[*upstream.Error](err); !ok || verr.Kind != upstream.KindTimeout {
		t.Fatalf("err = %v, want a timeout", err)
	}
}
