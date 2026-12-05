package server

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"reflect"
	"strings"
	"testing"
	"time"

	"github.com/zelenevn/probono/backend/simple-adapter/internal/upstream"
)

const testSecret = "0123456789abcdef0123456789abcdef"

type fakeVendor struct {
	calls []upstream.Request
	resp  upstream.Response
	err   error
}

func (f *fakeVendor) Complete(_ context.Context, req upstream.Request) (upstream.Response, error) {
	f.calls = append(f.calls, req)
	return f.resp, f.err
}

var testConfig = Config{
	Secret: testSecret,
	Models: map[string]Route{
		"claude-opus-5-5": {Vendor: "anthropic", Model: "claude-opus-5-5"},
		"cheap":           {Vendor: "anthropic", Model: "claude-haiku-5-5"},
		"gpt":             {Vendor: "openai", Model: "gpt-5.6-terra"},
	},
	MaxTokens:    1000,
	MaxBodyBytes: 4096,
	Timeout:      time.Minute,
}

func newServer(t *testing.T, upstreams map[string]upstream.Client) http.Handler {
	t.Helper()
	s, err := New(testConfig, upstreams, slog.New(slog.NewTextHandler(io.Discard, nil)))
	if err != nil {
		t.Fatal(err)
	}
	s.now = func() time.Time { return time.Unix(1764800000, 0) }
	return s.Handler()
}

// newTestServer serves every vendor through v.
func newTestServer(t *testing.T, v upstream.Client) http.Handler {
	return newServer(t, map[string]upstream.Client{"anthropic": v, "openai": v})
}

func TestNewNeedsEveryVendor(t *testing.T) {
	_, err := New(testConfig, map[string]upstream.Client{"anthropic": &fakeVendor{}}, slog.Default())
	if err == nil || !strings.Contains(err.Error(), `no client for vendor "openai"`) {
		t.Fatalf("err = %v", err)
	}
}

func TestRouting(t *testing.T) {
	anthropic, openai := &fakeVendor{}, &fakeVendor{}
	h := newServer(t, map[string]upstream.Client{"anthropic": anthropic, "openai": openai})
	for _, model := range []string{"gpt", "cheap", "gpt"} {
		rec := post(t, h, "Bearer "+testSecret, `{"model":"`+model+`","max_tokens":10,"messages":[{"role":"user","content":"hi"}]}`)
		if rec.Code != http.StatusOK {
			t.Fatalf("%s: status = %d, body = %s", model, rec.Code, rec.Body)
		}
	}
	if len(openai.calls) != 2 || openai.calls[0].Model != "gpt-5.6-terra" {
		t.Errorf("openai calls = %+v", openai.calls)
	}
	if len(anthropic.calls) != 1 || anthropic.calls[0].Model != "claude-haiku-5-5" {
		t.Errorf("anthropic calls = %+v", anthropic.calls)
	}
}

func post(t *testing.T, h http.Handler, auth, body string) *httptest.ResponseRecorder {
	t.Helper()
	req := httptest.NewRequest(http.MethodPost, "/v1/chat/completions", strings.NewReader(body))
	if auth != "" {
		req.Header.Set("Authorization", auth)
	}
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	return rec
}

func errorCode(t *testing.T, rec *httptest.ResponseRecorder) string {
	t.Helper()
	var body errorBody
	if err := json.Unmarshal(rec.Body.Bytes(), &body); err != nil {
		t.Fatalf("error body %q: %v", rec.Body, err)
	}
	return body.Error.Code
}

const validBody = `{"model":"claude-opus-5-5","max_tokens":100,"messages":[{"role":"user","content":"hi"}]}`

func TestHealthz(t *testing.T) {
	rec := httptest.NewRecorder()
	newTestServer(t, &fakeVendor{}).ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/healthz", nil))
	if rec.Code != http.StatusOK {
		t.Fatalf("status = %d", rec.Code)
	}
}

func TestUnauthorized(t *testing.T) {
	const want = `{"error":{"message":"missing or invalid bearer token","code":"unauthorized"}}`
	for _, auth := range []string{"", "Bearer ", "Bearer wrong", testSecret, "Basic " + testSecret, "Bearer " + testSecret + "x"} {
		for _, endpoint := range []struct{ method, path, body string }{
			{http.MethodPost, "/v1/chat/completions", validBody},
			{http.MethodGet, "/v1/models", ""},
		} {
			v := &fakeVendor{}
			req := httptest.NewRequest(endpoint.method, endpoint.path, strings.NewReader(endpoint.body))
			if auth != "" {
				req.Header.Set("Authorization", auth)
			}
			rec := httptest.NewRecorder()
			newTestServer(t, v).ServeHTTP(rec, req)
			if rec.Code != http.StatusUnauthorized || strings.TrimSpace(rec.Body.String()) != want {
				t.Errorf("%s, auth %q: status = %d, body = %s", endpoint.path, auth, rec.Code, rec.Body)
			}
			if len(v.calls) != 0 {
				t.Errorf("%s, auth %q: vendor was called", endpoint.path, auth)
			}
		}
	}
}

func getModels(t *testing.T, h http.Handler) *httptest.ResponseRecorder {
	t.Helper()
	req := httptest.NewRequest(http.MethodGet, "/v1/models", nil)
	req.Header.Set("Authorization", "Bearer "+testSecret)
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	return rec
}

func TestModels(t *testing.T) {
	tests := []struct {
		name   string
		models map[string]Route
		want   string
	}{
		{
			// Sorted by name; aliases do not reveal the vendor model.
			"allow-list", testConfig.Models,
			`{"object":"list","data":[` +
				`{"id":"cheap","object":"model","created":0,"owned_by":"anthropic"},` +
				`{"id":"claude-opus-5-5","object":"model","created":0,"owned_by":"anthropic"},` +
				`{"id":"gpt","object":"model","created":0,"owned_by":"openai"}]}`,
		},
		{"empty", nil, `{"object":"list","data":[]}`},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			cfg := testConfig
			cfg.Models = tt.models
			v := &fakeVendor{}
			s, err := New(cfg, map[string]upstream.Client{"anthropic": v, "openai": v}, slog.New(slog.NewTextHandler(io.Discard, nil)))
			if err != nil {
				t.Fatal(err)
			}
			h := s.Handler()
			for range 3 {
				rec := getModels(t, h)
				if rec.Code != http.StatusOK {
					t.Fatalf("status = %d, body = %s", rec.Code, rec.Body)
				}
				if got := strings.TrimSpace(rec.Body.String()); got != tt.want {
					t.Fatalf("body =\n%s\nwant\n%s", got, tt.want)
				}
				if ct := rec.Header().Get("Content-Type"); ct != "application/json" {
					t.Errorf("Content-Type = %q", ct)
				}
			}
			if len(v.calls) != 0 {
				t.Error("vendor was called")
			}
		})
	}
}

// TestModelsAreRequestable checks that every listed id is accepted as the
// model of a chat completion.
func TestModelsAreRequestable(t *testing.T) {
	h := newTestServer(t, &fakeVendor{})
	var list modelList
	if err := json.Unmarshal(getModels(t, h).Body.Bytes(), &list); err != nil {
		t.Fatal(err)
	}
	if len(list.Data) != len(testConfig.Models) {
		t.Fatalf("listed %d models, want %d", len(list.Data), len(testConfig.Models))
	}
	for _, m := range list.Data {
		rec := post(t, h, "Bearer "+testSecret, `{"model":"`+m.ID+`","max_tokens":10,"messages":[{"role":"user","content":"hi"}]}`)
		if rec.Code != http.StatusOK {
			t.Errorf("%s: status = %d, body = %s", m.ID, rec.Code, rec.Body)
		}
	}
}

func TestInvalidRequests(t *testing.T) {
	big := `{"model":"claude-opus-5-5","max_tokens":100,"messages":[{"role":"user","content":"` + strings.Repeat("a", 5000) + `"}]}`
	tests := []struct {
		name   string
		body   string
		status int
		msg    string
	}{
		{"not json", `hello`, 400, "invalid request body"},
		{"trailing data", validBody + `{}`, 400, "unexpected data"},
		{"unknown field", `{"model":"claude-opus-5-5","max_tokens":100,"top_p":1,"messages":[{"role":"user","content":"hi"}]}`, 400, `unknown field "top_p"`},
		{"content parts", `{"model":"claude-opus-5-5","max_tokens":100,"messages":[{"role":"user","content":[{"type":"text","text":"hi"}]}]}`, 400, "invalid request body"},
		{"model not allowed", `{"model":"gpt-5","max_tokens":100,"messages":[{"role":"user","content":"hi"}]}`, 400, `model "gpt-5" is not available`},
		{"vendor id is not a name", `{"model":"claude-haiku-5-5","max_tokens":100,"messages":[{"role":"user","content":"hi"}]}`, 400, "is not available"},
		{"stream", `{"model":"claude-opus-5-5","max_tokens":100,"stream":true,"messages":[{"role":"user","content":"hi"}]}`, 400, "stream is not supported"},
		{"no max_tokens", `{"model":"claude-opus-5-5","messages":[{"role":"user","content":"hi"}]}`, 400, "max_tokens is required"},
		{"zero max_tokens", `{"model":"claude-opus-5-5","max_tokens":0,"messages":[{"role":"user","content":"hi"}]}`, 400, "between 1 and 1000"},
		{"max_tokens over cap", `{"model":"claude-opus-5-5","max_tokens":1001,"messages":[{"role":"user","content":"hi"}]}`, 400, "between 1 and 1000"},
		{"no messages", `{"model":"claude-opus-5-5","max_tokens":100,"messages":[]}`, 400, "last message must have role user"},
		{"only system", `{"model":"claude-opus-5-5","max_tokens":100,"messages":[{"role":"system","content":"be brief"}]}`, 400, "last message must have role user"},
		{"ends with assistant", `{"model":"claude-opus-5-5","max_tokens":100,"messages":[{"role":"user","content":"hi"},{"role":"assistant","content":"he"}]}`, 400, "last message must have role user"},
		{"late system", `{"model":"claude-opus-5-5","max_tokens":100,"messages":[{"role":"user","content":"hi"},{"role":"system","content":"x"},{"role":"user","content":"hi"}]}`, 400, "messages[1]: system messages must come before"},
		{"bad role", `{"model":"claude-opus-5-5","max_tokens":100,"messages":[{"role":"tool","content":"x"}]}`, 400, `unsupported role "tool"`},
		{"empty content", `{"model":"claude-opus-5-5","max_tokens":100,"messages":[{"role":"user","content":"  "}]}`, 400, "messages[0].content must not be empty"},
		{"body too large", big, 413, "larger than 4096 bytes"},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			v := &fakeVendor{}
			rec := post(t, newTestServer(t, v), "Bearer "+testSecret, tt.body)
			if rec.Code != tt.status {
				t.Fatalf("status = %d, want %d, body = %s", rec.Code, tt.status, rec.Body)
			}
			var body errorBody
			json.Unmarshal(rec.Body.Bytes(), &body)
			if !strings.Contains(body.Error.Message, tt.msg) {
				t.Errorf("message = %q, want it to contain %q", body.Error.Message, tt.msg)
			}
			if len(v.calls) != 0 {
				t.Error("vendor was called")
			}
		})
	}
}

func TestCompletion(t *testing.T) {
	v := &fakeVendor{resp: upstream.Response{
		ID:           "msg_1",
		Model:        "claude-haiku-5-5",
		Text:         "Hello!",
		FinishReason: upstream.FinishLength,
		Usage:        upstream.Usage{PromptTokens: 12, CompletionTokens: 30, ReasoningTokens: 8},
	}}
	body := `{"model":"cheap","max_tokens":100,"seed":42,"temperature":0,"messages":[
		{"role":"system","content":"Be brief."},
		{"role":"system","content":"Answer in English."},
		{"role":"user","content":"hi"},
		{"role":"assistant","content":"hello"},
		{"role":"user","content":"again"}]}`
	rec := post(t, newTestServer(t, v), "Bearer "+testSecret, body)
	if rec.Code != http.StatusOK {
		t.Fatalf("status = %d, body = %s", rec.Code, rec.Body)
	}

	seed, temp := int64(42), 0.0
	wantReq := upstream.Request{
		Model:  "claude-haiku-5-5",
		System: "Be brief.\n\nAnswer in English.",
		Messages: []upstream.Message{
			{Role: upstream.RoleUser, Content: "hi"},
			{Role: upstream.RoleAssistant, Content: "hello"},
			{Role: upstream.RoleUser, Content: "again"},
		},
		MaxTokens:   100,
		Seed:        &seed,
		Temperature: &temp,
	}
	if len(v.calls) != 1 || !reflect.DeepEqual(v.calls[0], wantReq) {
		t.Fatalf("vendor calls = %+v, want %+v", v.calls, wantReq)
	}

	want := `{"id":"msg_1","object":"chat.completion","created":1764800000,"model":"claude-haiku-5-5",` +
		`"choices":[{"index":0,"message":{"role":"assistant","content":"Hello!"},"finish_reason":"length"}],` +
		`"usage":{"prompt_tokens":12,"completion_tokens":30,"total_tokens":42,"completion_tokens_details":{"reasoning_tokens":8}}}`
	if got := strings.TrimSpace(rec.Body.String()); got != want {
		t.Errorf("body =\n%s\nwant\n%s", got, want)
	}
	if ct := rec.Header().Get("Content-Type"); ct != "application/json" {
		t.Errorf("Content-Type = %q", ct)
	}
}

func TestCanonicalRequest(t *testing.T) {
	tests := []struct {
		name      string
		body      string
		maxTokens int64
	}{
		{"maxTokens and template", `{"model":"cheap","template":"chatml","maxTokens":256,"seed":0,"temperature":0,"messages":[{"role":"user","content":"price"}]}`, 256},
		{"gateway added a larger max_tokens", `{"model":"cheap","template":"chatml","maxTokens":256,"max_tokens":1000,"seed":0,"temperature":0,"messages":[{"role":"user","content":"hi"}]}`, 256},
		{"max_tokens smaller than maxTokens", `{"model":"cheap","maxTokens":500,"max_tokens":100,"messages":[{"role":"user","content":"hi"}]}`, 100},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			v := &fakeVendor{resp: upstream.Response{ID: "msg_1", Model: "claude-haiku-5-5", Text: "ok", FinishReason: upstream.FinishStop}}
			rec := post(t, newTestServer(t, v), "Bearer "+testSecret, tt.body)
			if rec.Code != http.StatusOK {
				t.Fatalf("status = %d, body = %s", rec.Code, rec.Body)
			}
			if len(v.calls) != 1 || v.calls[0].MaxTokens != tt.maxTokens {
				t.Fatalf("vendor calls = %+v, want MaxTokens %d", v.calls, tt.maxTokens)
			}
		})
	}
}

func TestCanonicalRequestRefusals(t *testing.T) {
	tests := []struct {
		name string
		body string
		msg  string
	}{
		{"other template", `{"model":"cheap","template":"llama3","maxTokens":100,"messages":[{"role":"user","content":"hi"}]}`, `template "llama3" is not supported`},
		{"zero maxTokens", `{"model":"cheap","maxTokens":0,"messages":[{"role":"user","content":"hi"}]}`, "between 1 and 1000"},
		{"maxTokens over cap", `{"model":"cheap","maxTokens":1001,"messages":[{"role":"user","content":"hi"}]}`, "between 1 and 1000"},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			v := &fakeVendor{}
			rec := post(t, newTestServer(t, v), "Bearer "+testSecret, tt.body)
			if rec.Code != http.StatusBadRequest {
				t.Fatalf("status = %d, body = %s", rec.Code, rec.Body)
			}
			var body errorBody
			json.Unmarshal(rec.Body.Bytes(), &body)
			if !strings.Contains(body.Error.Message, tt.msg) {
				t.Errorf("message = %q, want it to contain %q", body.Error.Message, tt.msg)
			}
			if len(v.calls) != 0 {
				t.Errorf("vendor was called: %+v", v.calls)
			}
		})
	}
}

func TestVendorErrors(t *testing.T) {
	tests := []struct {
		err    error
		status int
		code   string
	}{
		{&upstream.Error{Kind: upstream.KindBadRequest, Err: errors.New("prompt is too long")}, 400, "upstream_rejected"},
		{&upstream.Error{Kind: upstream.KindRateLimited, Err: errors.New("429")}, 429, "upstream_rate_limited"},
		{&upstream.Error{Kind: upstream.KindTimeout, Err: context.DeadlineExceeded}, 504, "upstream_timeout"},
		{&upstream.Error{Kind: upstream.KindUnavailable, Err: errors.New("529 overloaded")}, 502, "upstream_unavailable"},
		{errors.New("unclassified"), 502, "upstream_unavailable"},
	}
	for _, tt := range tests {
		rec := post(t, newTestServer(t, &fakeVendor{err: tt.err}), "Bearer "+testSecret, validBody)
		if rec.Code != tt.status || errorCode(t, rec) != tt.code {
			t.Errorf("%v: status = %d, body = %s", tt.err, rec.Code, rec.Body)
		}
		if strings.Contains(rec.Body.String(), tt.err.Error()) {
			t.Errorf("%v: vendor error leaked into the response", tt.err)
		}
	}
}
