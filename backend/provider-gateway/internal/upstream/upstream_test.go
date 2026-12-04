package upstream

import (
	"bytes"
	"context"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"reflect"
	"strings"
	"testing"
	"time"
)

const testKey = "sk-proj-test-key-0123456789"

// seen is what a fake upstream received.
type seen struct {
	method string
	path   string
	header http.Header
	body   []byte
}

// newUpstream serves h under /v1 and returns the base URL and the last
// request it received.
func newUpstream(t *testing.T, h http.HandlerFunc) (string, *seen) {
	t.Helper()
	s := &seen{}
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		s.method, s.path, s.header = r.Method, r.URL.Path, r.Header.Clone()
		s.body, _ = io.ReadAll(r.Body)
		h(w, r)
	}))
	t.Cleanup(srv.Close)
	return srv.URL + "/v1", s
}

func reply(status int, contentType, body string) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", contentType)
		w.WriteHeader(status)
		io.WriteString(w, body)
	}
}

// echoAuth answers 401 quoting the Authorization header, like vendors do.
func echoAuth(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(http.StatusUnauthorized)
	io.WriteString(w, `{"error":{"message":"Incorrect API key provided: `+
		strings.TrimPrefix(r.Header.Get("Authorization"), "Bearer ")+`","code":"invalid_api_key"}}`)
}

// hang waits until the client gives up.
func hang(w http.ResponseWriter, r *http.Request) {
	<-r.Context().Done()
}

// hangInBody sends the headers and part of the body, then waits until the
// client gives up.
func hangInBody(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Content-Type", "text/event-stream")
	w.WriteHeader(http.StatusOK)
	io.WriteString(w, `{"object":"list","data":[`)
	w.(http.Flusher).Flush()
	<-r.Context().Done()
}

func TestChatCompletionsRequest(t *testing.T) {
	body := []byte("{ \"model\":\"llama3\",\n\t\"messages\":[{\"role\":\"user\",\"content\":\"hi \\u00e9\"}],  \"x_unknown\":{\"a\":[1,2.50,null]} }\r\n")
	tests := []struct {
		name     string
		key      string
		slash    string
		wantAuth string
	}{
		{"key", testKey, "", "Bearer " + testKey},
		{"key trailing slash", testKey, "/", "Bearer " + testKey},
		{"no key", "", "", ""},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			base, s := newUpstream(t, reply(200, "application/json", `{}`))
			_, err := New(base+tt.slash, tt.key, nil).ChatCompletions(context.Background(), body)
			if err != nil {
				t.Fatal(err)
			}
			if s.method != http.MethodPost || s.path != "/v1/chat/completions" {
				t.Errorf("request = %s %s, want POST /v1/chat/completions", s.method, s.path)
			}
			if got := s.header.Get("Authorization"); got != tt.wantAuth {
				t.Errorf("Authorization = %q, want %q", got, tt.wantAuth)
			}
			if _, ok := s.header["Authorization"]; !ok && tt.wantAuth != "" || ok && tt.wantAuth == "" {
				t.Errorf("Authorization present = %v, want %v", ok, tt.wantAuth != "")
			}
			if got := s.header.Get("Content-Type"); got != "application/json" {
				t.Errorf("Content-Type = %q, want application/json", got)
			}
			if !bytes.Equal(s.body, body) {
				t.Errorf("body = %q, want %q", s.body, body)
			}
		})
	}
}

func TestChatCompletionsResult(t *testing.T) {
	stream := "data: {\"choices\":[{\"delta\":{\"content\":\"Hel\"}}]}\n\n" +
		"data: {\"choices\":[{\"delta\":{\"content\":\"lo\"}}]}\n\n" +
		": keep-alive\n\n" +
		"data: [DONE]\n\n"
	tests := []struct {
		name    string
		handler http.HandlerFunc
		want    Result
	}{
		{
			name:    "ok",
			handler: reply(200, "application/json", `{"id":"c1","choices":[]}`),
			want:    Result{Status: 200, ContentType: "application/json", Body: []byte(`{"id":"c1","choices":[]}`)},
		},
		{
			name:    "bad request",
			handler: reply(400, "application/json; charset=utf-8", `{"error":{"message":"bad model"}}`),
			want:    Result{Status: 400, ContentType: "application/json; charset=utf-8", Body: []byte(`{"error":{"message":"bad model"}}`)},
		},
		{
			name:    "server error",
			handler: reply(503, "text/plain", "overloaded\n"),
			want:    Result{Status: 503, ContentType: "text/plain", Body: []byte("overloaded\n")},
		},
		{
			name: "stream",
			handler: func(w http.ResponseWriter, r *http.Request) {
				w.Header().Set("Content-Type", "text/event-stream")
				w.WriteHeader(200)
				for _, ev := range strings.SplitAfter(stream, "\n\n") {
					io.WriteString(w, ev)
					w.(http.Flusher).Flush()
					time.Sleep(5 * time.Millisecond)
				}
			},
			want: Result{Status: 200, ContentType: "text/event-stream", Body: []byte(stream)},
		},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			base, _ := newUpstream(t, tt.handler)
			got, err := New(base, testKey, nil).ChatCompletions(context.Background(), []byte(`{}`))
			if err != nil {
				t.Fatal(err)
			}
			if !reflect.DeepEqual(got, tt.want) {
				t.Errorf("got %+v (body %q), want %+v (body %q)", got, got.Body, tt.want, tt.want.Body)
			}
		})
	}
}

func TestChatCompletionsRedactsKey(t *testing.T) {
	tests := []struct {
		name string
		key  string
		want string
	}{
		{"key", testKey, `{"error":{"message":"Incorrect API key provided: [redacted]","code":"invalid_api_key"}}`},
		{"no key", "", `{"error":{"message":"Incorrect API key provided: ","code":"invalid_api_key"}}`},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			base, _ := newUpstream(t, echoAuth)
			res, err := New(base, tt.key, nil).ChatCompletions(context.Background(), []byte(`{}`))
			if err != nil {
				t.Fatal(err)
			}
			if res.Status != http.StatusUnauthorized || string(res.Body) != tt.want {
				t.Errorf("got %d %q, want 401 %q", res.Status, res.Body, tt.want)
			}
		})
	}
}

func TestChatCompletionsDoesNotFollowRedirects(t *testing.T) {
	other, otherSeen := newUpstream(t, reply(200, "application/json", `{}`))
	base, _ := newUpstream(t, func(w http.ResponseWriter, r *http.Request) {
		http.Redirect(w, r, other+"/chat/completions", http.StatusTemporaryRedirect)
	})
	hc := &http.Client{}
	res, err := New(base, testKey, hc).ChatCompletions(context.Background(), []byte(`{}`))
	if err != nil {
		t.Fatal(err)
	}
	if res.Status != http.StatusTemporaryRedirect {
		t.Errorf("status = %d, want %d", res.Status, http.StatusTemporaryRedirect)
	}
	if otherSeen.method != "" {
		t.Errorf("redirect target was called")
	}
	if hc.CheckRedirect != nil {
		t.Errorf("the caller's http.Client was modified")
	}
}

func TestBodyCap(t *testing.T) {
	const max = 64
	models := `{"data":[{"id":"m"}],"pad":"` // padded to the size below
	tests := []struct {
		name    string
		size    int
		wantErr bool
	}{
		{"at cap", max, false},
		{"over cap", max + 1, true},
	}
	for _, tt := range tests {
		body := models + strings.Repeat("x", tt.size-len(models)-2) + `"}`
		t.Run("chat "+tt.name, func(t *testing.T) {
			base, _ := newUpstream(t, reply(200, "application/json", body))
			c := New(base, testKey, nil)
			c.maxBody = max
			res, err := c.ChatCompletions(context.Background(), []byte(`{}`))
			if gotErr := err != nil; gotErr != tt.wantErr {
				t.Fatalf("err = %v, want error %v", err, tt.wantErr)
			}
			if !tt.wantErr && len(res.Body) != tt.size {
				t.Errorf("body length = %d, want %d", len(res.Body), tt.size)
			}
		})
		t.Run("models "+tt.name, func(t *testing.T) {
			base, _ := newUpstream(t, reply(200, "application/json", body))
			c := New(base, testKey, nil)
			c.maxBody = max
			_, err := c.Models(context.Background())
			if gotErr := err != nil; gotErr != tt.wantErr {
				t.Fatalf("err = %v, want error %v", err, tt.wantErr)
			}
		})
	}
}

func TestDeadline(t *testing.T) {
	tests := []struct {
		name    string
		handler http.HandlerFunc
	}{
		{"waiting for headers", hang},
		{"reading body", hangInBody},
	}
	calls := map[string]func(*Client, context.Context) error{
		"chat": func(c *Client, ctx context.Context) error {
			_, err := c.ChatCompletions(ctx, []byte(`{}`))
			return err
		},
		"models": func(c *Client, ctx context.Context) error {
			_, err := c.Models(ctx)
			return err
		},
	}
	for _, tt := range tests {
		for call, fn := range calls {
			t.Run(call+" "+tt.name, func(t *testing.T) {
				base, _ := newUpstream(t, tt.handler)
				ctx, cancel := context.WithTimeout(context.Background(), 100*time.Millisecond)
				defer cancel()
				err := fn(New(base, testKey, nil), ctx)
				if !errors.Is(err, context.DeadlineExceeded) {
					t.Errorf("err = %v, want context.DeadlineExceeded", err)
				}
			})
		}
	}
}

func TestModels(t *testing.T) {
	tests := []struct {
		name string
		body string
		want []Model
	}{
		{
			name: "openai",
			body: `{"object":"list","data":[
				{"id":"gpt-5.5","object":"model","created":1764800000,"owned_by":"openai","permission":[]},
				{"id":"","object":"model"},
				{"object":"model"},
				{"id":"llama3:8b","object":"model","owned_by":"library"}],"has_more":false}`,
			want: []Model{
				{ID: "gpt-5.5", Object: "model", Created: 1764800000, OwnedBy: "openai"},
				{ID: "llama3:8b", Object: "model", OwnedBy: "library"},
			},
		},
		{
			name: "empty",
			body: `{"object":"list","data":[]}`,
			want: []Model{},
		},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			base, s := newUpstream(t, reply(200, "application/json", tt.body))
			got, err := New(base+"/", testKey, nil).Models(context.Background())
			if err != nil {
				t.Fatal(err)
			}
			if !reflect.DeepEqual(got, tt.want) {
				t.Errorf("got %+v, want %+v", got, tt.want)
			}
			if s.method != http.MethodGet || s.path != "/v1/models" {
				t.Errorf("request = %s %s, want GET /v1/models", s.method, s.path)
			}
			if got := s.header.Get("Authorization"); got != "Bearer "+testKey {
				t.Errorf("Authorization = %q", got)
			}
		})
	}
}

func TestModelsNoKey(t *testing.T) {
	base, s := newUpstream(t, reply(200, "application/json", `{"object":"list","data":[]}`))
	if _, err := New(base, "", nil).Models(context.Background()); err != nil {
		t.Fatal(err)
	}
	if _, ok := s.header["Authorization"]; ok {
		t.Errorf("Authorization sent without a key")
	}
}

func TestModelsErrors(t *testing.T) {
	other, _ := newUpstream(t, reply(200, "application/json", `{"object":"list","data":[]}`))
	tests := []struct {
		name    string
		handler http.HandlerFunc
		wantErr string
	}{
		{"unauthorized", echoAuth, "status 401"},
		{"server error", reply(500, "application/json", `{"object":"list","data":[]}`), "status 500"},
		{"redirect", func(w http.ResponseWriter, r *http.Request) {
			http.Redirect(w, r, other+"/models", http.StatusFound)
		}, "status 302"},
		{"not json", reply(200, "text/html", "<html>"+testKey+"</html>"), "not a model list"},
		{"no data", reply(200, "application/json", `{"object":"list"}`), "not a model list"},
		{"null data", reply(200, "application/json", `{"object":"list","data":null}`), "not a model list"},
		{"data not a list", reply(200, "application/json", `{"object":"list","data":{"id":"x"}}`), "not a model list"},
		{"array", reply(200, "application/json", `[{"id":"x"}]`), "not a model list"},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			base, _ := newUpstream(t, tt.handler)
			_, err := New(base, testKey, nil).Models(context.Background())
			if err == nil || !strings.Contains(err.Error(), tt.wantErr) {
				t.Errorf("err = %v, want one containing %q", err, tt.wantErr)
			}
		})
	}
}

// TestErrorsDoNotContainKey covers every failure mode of both calls, with
// upstreams that put the key wherever they can.
func TestErrorsDoNotContainKey(t *testing.T) {
	closed := httptest.NewServer(http.NotFoundHandler())
	closedURL := closed.URL + "/v1"
	closed.Close()

	keyBody := func(contentType string) http.HandlerFunc {
		return reply(200, contentType, strings.Repeat(testKey, 10))
	}
	tests := []struct {
		name    string
		base    string // used instead of a fake upstream when set
		handler http.HandlerFunc
		short   bool // context deadline of 100ms
	}{
		{name: "connection refused", base: closedURL},
		{name: "bad base url", base: "http://bad host/v1"},
		{name: "unauthorized", handler: echoAuth},
		{name: "not json", handler: reply(200, "text/html", "<p>"+testKey+"</p>")},
		{name: "oversized", handler: keyBody("text/plain")},
		{name: "deadline in headers", handler: hang, short: true},
		{name: "deadline in body", handler: func(w http.ResponseWriter, r *http.Request) {
			w.WriteHeader(200)
			io.WriteString(w, testKey)
			w.(http.Flusher).Flush()
			<-r.Context().Done()
		}, short: true},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			base := tt.base
			if base == "" {
				base, _ = newUpstream(t, tt.handler)
			}
			c := New(base, testKey, nil)
			c.maxBody = int64(len(testKey)) * 5
			ctx := context.Background()
			if tt.short {
				var cancel context.CancelFunc
				ctx, cancel = context.WithTimeout(ctx, 100*time.Millisecond)
				defer cancel()
			}

			var errs []error
			_, err := c.Models(ctx)
			errs = append(errs, err)
			if _, err := c.ChatCompletions(ctx, []byte(`{}`)); err != nil {
				errs = append(errs, err)
			}
			for _, err := range errs {
				if err == nil {
					t.Fatal("Models returned no error")
				}
				if strings.Contains(err.Error(), testKey) {
					t.Errorf("error contains the key: %v", err)
				}
			}
		})
	}
}
