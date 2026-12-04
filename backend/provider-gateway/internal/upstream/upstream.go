// Package upstream calls the provider's OpenAI-compatible server.
package upstream

import (
	"context"
	"errors"
	"net/http"
)

var errNotImplemented = errors.New("not implemented")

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
}

// New takes a baseURL that already ends in /v1 or the provider's equivalent.
// The key is sent as a bearer token when not empty.
func New(baseURL, apiKey string, hc *http.Client) *Client {
	return &Client{baseURL: baseURL, apiKey: apiKey, hc: hc}
}

// Models lists the upstream's models: GET {base}/models.
func (c *Client) Models(ctx context.Context) ([]Model, error) {
	return nil, errNotImplemented
}

// ChatCompletions forwards body unchanged: POST {base}/chat/completions. A
// non-2xx status is a Result, not an error.
func (c *Client) ChatCompletions(ctx context.Context, body []byte) (Result, error) {
	return Result{}, errNotImplemented
}
