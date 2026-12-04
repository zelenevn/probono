// Package upstream calls the provider's OpenAI-compatible server.
//
// The package does not log. Its errors never contain the API key or an
// upstream response body, since an upstream may echo the key back.
package upstream

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"strings"
)

// maxBodyBytes caps a response body. A larger one is an error rather than a
// truncated answer, because a cut-off completion is not worth paying for.
const maxBodyBytes = 16 << 20

// redacted replaces the API key in a response body returned to the caller.
const redacted = "[redacted]"

type Model struct {
	ID      string `json:"id"`
	Object  string `json:"object"`
	Created int64  `json:"created,omitempty"`
	OwnedBy string `json:"owned_by,omitempty"`
}

type Result struct {
	Status      int
	ContentType string
	Body        []byte // whole body; for a stream, every SSE event as received
}

type Client struct {
	baseURL string
	apiKey  string
	hc      *http.Client
	maxBody int64
}

// New takes a baseURL that already ends in /v1 or the provider's equivalent,
// with or without a trailing slash. The key is sent as a bearer token when not
// empty. A nil hc means http.DefaultClient.
//
// The client works on a copy of hc that does not follow redirects: the key is
// meant for the configured host only, and a redirect answer is returned as is
// (a Result from ChatCompletions, an error from Models). hc itself is not
// modified.
func New(baseURL, apiKey string, hc *http.Client) *Client {
	if hc == nil {
		hc = http.DefaultClient
	}
	noRedirect := *hc
	noRedirect.CheckRedirect = func(*http.Request, []*http.Request) error {
		return http.ErrUseLastResponse
	}
	return &Client{
		baseURL: strings.TrimRight(baseURL, "/"),
		apiKey:  apiKey,
		hc:      &noRedirect,
		maxBody: maxBodyBytes,
	}
}

// Models lists the upstream's models: GET {base}/models. Entries without an
// id are skipped. A non-2xx status is an error that carries only the code.
func (c *Client) Models(ctx context.Context) ([]Model, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, c.baseURL+"/models", nil)
	if err != nil {
		return nil, fmt.Errorf("upstream: models: %w", err)
	}
	req.Header.Set("Accept", "application/json")
	status, _, body, err := c.do(req)
	if err != nil {
		return nil, fmt.Errorf("upstream: models: %w", err)
	}
	if status < 200 || status > 299 {
		return nil, fmt.Errorf("upstream: models: status %d", status)
	}

	var list struct {
		Data *[]Model `json:"data"`
	}
	if err := json.Unmarshal(body, &list); err != nil || list.Data == nil {
		// The decoder's message can quote the body, so it is left out.
		return nil, errors.New("upstream: models: response is not a model list")
	}
	models := make([]Model, 0, len(*list.Data))
	for _, m := range *list.Data {
		if m.ID != "" {
			models = append(models, m)
		}
	}
	return models, nil
}

// ChatCompletions forwards body unchanged: POST {base}/chat/completions. A
// non-2xx status is a Result, not an error. A stream is read to its end. The
// key is replaced in the returned body, because vendors quote it in errors.
func (c *Client) ChatCompletions(ctx context.Context, body []byte) (Result, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, c.baseURL+"/chat/completions", bytes.NewReader(body))
	if err != nil {
		return Result{}, fmt.Errorf("upstream: chat completions: %w", err)
	}
	req.Header.Set("Content-Type", "application/json")
	status, contentType, respBody, err := c.do(req)
	if err != nil {
		return Result{}, fmt.Errorf("upstream: chat completions: %w", err)
	}
	if c.apiKey != "" {
		respBody = bytes.ReplaceAll(respBody, []byte(c.apiKey), []byte(redacted))
	}
	return Result{Status: status, ContentType: contentType, Body: respBody}, nil
}

// do sends req with the key and reads the whole body up to c.maxBody.
func (c *Client) do(req *http.Request) (status int, contentType string, body []byte, err error) {
	if c.apiKey != "" {
		req.Header.Set("Authorization", "Bearer "+c.apiKey)
	}
	resp, err := c.hc.Do(req)
	if err != nil {
		return 0, "", nil, err
	}
	defer resp.Body.Close()

	body, err = io.ReadAll(io.LimitReader(resp.Body, c.maxBody+1))
	if err != nil {
		// Make a deadline hit while reading the body match
		// context.DeadlineExceeded whatever the transport reports.
		if ctxErr := req.Context().Err(); ctxErr != nil && !errors.Is(err, ctxErr) {
			err = fmt.Errorf("%w: %w", ctxErr, err)
		}
		return 0, "", nil, fmt.Errorf("reading response: %w", err)
	}
	if int64(len(body)) > c.maxBody {
		return 0, "", nil, fmt.Errorf("response body exceeds %d bytes", c.maxBody)
	}
	return resp.StatusCode, resp.Header.Get("Content-Type"), body, nil
}
