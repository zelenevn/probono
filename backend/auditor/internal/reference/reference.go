// Package reference runs a request on the reference copy of a model, through
// an OpenAI-compatible server.
package reference

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"

	"github.com/zelenevn/probono/packages/shared"
)

const maxBodyBytes = 8 << 20

type Client struct {
	base string
	key  string
	hc   *http.Client
}

// New returns a client for the server at base, a URL ending in /v1 or its
// equivalent, without a trailing slash. key is sent as a bearer token when
// not empty; no error this package returns contains it.
func New(base, key string, hc *http.Client) *Client {
	return &Client{base: base, key: key, hc: hc}
}

type chatRequest struct {
	Model       string               `json:"model"`
	Messages    []shared.ChatMessage `json:"messages"`
	Seed        int64                `json:"seed"`
	Temperature int                  `json:"temperature"`
	MaxTokens   int64                `json:"max_tokens"`
	Stream      bool                 `json:"stream"`
}

// Complete re-runs the request on the model the reference server knows as
// model, and returns the answer text. The output limit is the request's own.
// Every error is the auditor's side failing, never a finding about a
// provider.
func (c *Client) Complete(ctx context.Context, model string, request shared.InferenceRequest) (string, error) {
	messages := request.Messages
	if messages == nil {
		messages = []shared.ChatMessage{}
	}
	body, err := json.Marshal(chatRequest{
		Model: model, Messages: messages, Seed: request.Seed,
		Temperature: 0, MaxTokens: request.MaxTokens, Stream: false,
	})
	if err != nil {
		return "", fmt.Errorf("reference: %w", err)
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, c.base+"/chat/completions", bytes.NewReader(body))
	if err != nil {
		return "", errors.New("reference: malformed URL")
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Accept", "application/json")
	if c.key != "" {
		req.Header.Set("Authorization", "Bearer "+c.key)
	}
	resp, err := c.hc.Do(req)
	if err != nil {
		return "", fmt.Errorf("reference: %w", err)
	}
	defer resp.Body.Close()
	raw, err := io.ReadAll(io.LimitReader(resp.Body, maxBodyBytes+1))
	if err != nil {
		return "", fmt.Errorf("reference: %w", err)
	}
	if resp.StatusCode != http.StatusOK {
		return "", fmt.Errorf("reference: HTTP %d", resp.StatusCode)
	}
	if len(raw) > maxBodyBytes {
		return "", errors.New("reference: the answer is too large")
	}
	var answer struct {
		Choices []struct {
			Message struct {
				Content *string `json:"content"`
			} `json:"message"`
		} `json:"choices"`
	}
	if err := json.Unmarshal(raw, &answer); err != nil {
		return "", errors.New("reference: the answer is not JSON")
	}
	if len(answer.Choices) == 0 || answer.Choices[0].Message.Content == nil {
		return "", errors.New("reference: the answer has no choices[0].message.content")
	}
	return *answer.Choices[0].Message.Content, nil
}
