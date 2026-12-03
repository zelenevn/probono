package anthropic

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"reflect"
	"testing"
	"time"

	"github.com/anthropics/anthropic-sdk-go/v2/option"

	"github.com/zelenevn/probono/backend/vendor-gateway/internal/upstream"
)

const testKey = "sk-ant-test-key"

// fakeAPI answers every request with status and body, and keeps the last
// request it saw.
type fakeAPI struct {
	status int
	body   string
	delay  time.Duration

	header http.Header
	req    map[string]any
}

func (f *fakeAPI) ServeHTTP(w http.ResponseWriter, r *http.Request) {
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

func newClient(t *testing.T, api *fakeAPI) *Client {
	t.Helper()
	srv := httptest.NewServer(api)
	t.Cleanup(srv.Close)
	return New(testKey, "low", option.WithBaseURL(srv.URL), option.WithMaxRetries(0))
}

func message(stopReason, content string) string {
	return `{"id":"msg_1","type":"message","role":"assistant","model":"claude-opus-5-5",
		"content":` + content + `,"stop_reason":"` + stopReason + `","stop_sequence":null,
		"usage":{"input_tokens":10,"output_tokens":40,"cache_creation_input_tokens":3,"cache_read_input_tokens":2,
		"output_tokens_details":{"thinking_tokens":15}}}`
}

func TestCompleteRequest(t *testing.T) {
	api := &fakeAPI{status: 200, body: message("end_turn", `[{"type":"text","text":"ok"}]`)}
	seed, temp := int64(7), 0.0
	_, err := newClient(t, api).Complete(context.Background(), upstream.Request{
		Model:  "claude-opus-5-5",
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

	if got := api.header.Get("Authorization"); got != "Bearer "+testKey {
		t.Errorf("Authorization = %q", got)
	}
	want := map[string]any{
		"model":      "claude-opus-5-5",
		"max_tokens": 256.0,
		"system":     []any{map[string]any{"type": "text", "text": "Be brief."}},
		"messages": []any{
			map[string]any{"role": "user", "content": []any{map[string]any{"type": "text", "text": "hi"}}},
			map[string]any{"role": "assistant", "content": []any{map[string]any{"type": "text", "text": "hello"}}},
			map[string]any{"role": "user", "content": []any{map[string]any{"type": "text", "text": "again"}}},
		},
		"output_config": map[string]any{"effort": "low"},
	}
	if !reflect.DeepEqual(api.req, want) {
		got, _ := json.MarshalIndent(api.req, "", "  ")
		t.Errorf("request body =\n%s", got)
	}
}

func TestCompleteNoSystem(t *testing.T) {
	api := &fakeAPI{status: 200, body: message("end_turn", `[{"type":"text","text":"ok"}]`)}
	_, err := newClient(t, api).Complete(context.Background(), upstream.Request{
		Model:     "claude-opus-5-5",
		Messages:  []upstream.Message{{Role: upstream.RoleUser, Content: "hi"}},
		MaxTokens: 16,
	})
	if err != nil {
		t.Fatal(err)
	}
	if _, ok := api.req["system"]; ok {
		t.Errorf("system sent: %v", api.req["system"])
	}
}

func TestCompleteResponse(t *testing.T) {
	tests := []struct {
		stopReason string
		want       upstream.FinishReason
	}{
		{"end_turn", upstream.FinishStop},
		{"stop_sequence", upstream.FinishStop},
		{"max_tokens", upstream.FinishLength},
		{"model_context_window_exceeded", upstream.FinishLength},
		{"refusal", upstream.FinishContentFilter},
	}
	content := `[{"type":"thinking","thinking":"","signature":"sig"},{"type":"text","text":"Hello, "},{"type":"text","text":"world."}]`
	for _, tt := range tests {
		api := &fakeAPI{status: 200, body: message(tt.stopReason, content)}
		got, err := newClient(t, api).Complete(context.Background(), upstream.Request{
			Model:     "claude-opus-5-5",
			Messages:  []upstream.Message{{Role: upstream.RoleUser, Content: "hi"}},
			MaxTokens: 64,
		})
		if err != nil {
			t.Fatalf("%s: %v", tt.stopReason, err)
		}
		want := upstream.Response{
			ID:           "msg_1",
			Model:        "claude-opus-5-5",
			Text:         "Hello, world.",
			FinishReason: tt.want,
			Usage:        upstream.Usage{PromptTokens: 15, CompletionTokens: 40, ReasoningTokens: 15},
		}
		if got != want {
			t.Errorf("%s: got %+v, want %+v", tt.stopReason, got, want)
		}
	}
}

func TestCompleteErrors(t *testing.T) {
	errBody := func(typ string) string {
		return `{"type":"error","error":{"type":"` + typ + `","message":"nope"}}`
	}
	tests := []struct {
		status int
		body   string
		want   upstream.Kind
	}{
		{400, errBody("invalid_request_error"), upstream.KindBadRequest},
		{413, errBody("request_too_large"), upstream.KindBadRequest},
		{429, errBody("rate_limit_error"), upstream.KindRateLimited},
		{401, errBody("authentication_error"), upstream.KindUnavailable},
		{404, errBody("not_found_error"), upstream.KindUnavailable},
		{500, errBody("api_error"), upstream.KindUnavailable},
		{529, errBody("overloaded_error"), upstream.KindUnavailable},
	}
	for _, tt := range tests {
		api := &fakeAPI{status: tt.status, body: tt.body}
		_, err := newClient(t, api).Complete(context.Background(), upstream.Request{
			Model:     "claude-opus-5-5",
			Messages:  []upstream.Message{{Role: upstream.RoleUser, Content: "hi"}},
			MaxTokens: 64,
		})
		verr, ok := errors.AsType[*upstream.Error](err)
		if !ok || verr.Kind != tt.want {
			t.Errorf("status %d: err = %v, want kind %d", tt.status, err, tt.want)
		}
	}
}

func TestCompleteTimeout(t *testing.T) {
	api := &fakeAPI{status: 200, body: message("end_turn", `[]`), delay: 5 * time.Second}
	ctx, cancel := context.WithTimeout(context.Background(), 50*time.Millisecond)
	defer cancel()
	_, err := newClient(t, api).Complete(ctx, upstream.Request{
		Model:     "claude-opus-5-5",
		Messages:  []upstream.Message{{Role: upstream.RoleUser, Content: "hi"}},
		MaxTokens: 64,
	})
	verr, ok := errors.AsType[*upstream.Error](err)
	if !ok || verr.Kind != upstream.KindTimeout {
		t.Fatalf("err = %v, want a timeout", err)
	}
}
