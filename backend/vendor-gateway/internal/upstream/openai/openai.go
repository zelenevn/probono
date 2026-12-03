// Package openai implements upstream.Client on the OpenAI Chat Completions API.
package openai

import (
	"context"
	"errors"
	"fmt"
	"net/http"

	"github.com/openai/openai-go/v3"
	"github.com/openai/openai-go/v3/option"
	"github.com/openai/openai-go/v3/shared"

	"github.com/zelenevn/probono/backend/vendor-gateway/internal/upstream"
)

const baseURL = "https://api.openai.com/v1/"

type Client struct {
	api    openai.Client
	effort shared.ReasoningEffort
}

// New builds a client with the given key. Effort is sent as reasoning_effort
// unless empty; extra options are for tests. The base URL is set explicitly,
// so OPENAI_BASE_URL cannot redirect the key.
func New(apiKey, effort string, opts ...option.RequestOption) *Client {
	opts = append([]option.RequestOption{
		option.WithBaseURL(baseURL),
		option.WithAPIKey(apiKey),
	}, opts...)
	return &Client{
		api:    openai.NewClient(opts...),
		effort: shared.ReasoningEffort(effort),
	}
}

// Complete passes req.Seed, which OpenAI honours on a best-effort basis, and
// drops req.Temperature: support for it differs between reasoning models, and
// a request must not fail because of it. The system prompt goes in a developer
// message, which replaces system messages from o1 on.
func (c *Client) Complete(ctx context.Context, req upstream.Request) (upstream.Response, error) {
	params := openai.ChatCompletionNewParams{
		Model:               shared.ChatModel(req.Model),
		MaxCompletionTokens: openai.Int(req.MaxTokens),
		Messages:            make([]openai.ChatCompletionMessageParamUnion, 0, len(req.Messages)+1),
		ReasoningEffort:     c.effort,
	}
	if req.Seed != nil {
		params.Seed = openai.Int(*req.Seed)
	}
	if req.System != "" {
		params.Messages = append(params.Messages, openai.DeveloperMessage(req.System))
	}
	for _, m := range req.Messages {
		if m.Role == upstream.RoleAssistant {
			params.Messages = append(params.Messages, openai.AssistantMessage(m.Content))
		} else {
			params.Messages = append(params.Messages, openai.UserMessage(m.Content))
		}
	}

	resp, err := c.api.Chat.Completions.New(ctx, params)
	if err != nil {
		return upstream.Response{}, classify(err)
	}
	if len(resp.Choices) == 0 {
		return upstream.Response{}, &upstream.Error{Kind: upstream.KindUnavailable, Err: errors.New("openai: response has no choices")}
	}

	choice := resp.Choices[0]
	text, finish := choice.Message.Content, finishReason(choice.FinishReason)
	if choice.Message.Refusal != "" {
		finish = upstream.FinishContentFilter
		if text == "" {
			text = choice.Message.Refusal
		}
	}
	return upstream.Response{
		ID:           resp.ID,
		Model:        resp.Model,
		Text:         text,
		FinishReason: finish,
		Usage: upstream.Usage{
			// prompt_tokens already includes cached tokens.
			PromptTokens:     resp.Usage.PromptTokens,
			CompletionTokens: resp.Usage.CompletionTokens,
			ReasoningTokens:  resp.Usage.CompletionTokensDetails.ReasoningTokens,
		},
	}, nil
}

func finishReason(r string) upstream.FinishReason {
	switch r {
	case "length":
		return upstream.FinishLength
	case "content_filter":
		return upstream.FinishContentFilter
	default:
		return upstream.FinishStop
	}
}

func classify(err error) error {
	kind := upstream.KindUnavailable
	if apiErr, ok := errors.AsType[*openai.Error](err); ok {
		switch {
		case apiErr.StatusCode == http.StatusBadRequest, apiErr.StatusCode == http.StatusRequestEntityTooLarge:
			kind = upstream.KindBadRequest
		case apiErr.StatusCode == http.StatusTooManyRequests && !isBillingError(apiErr):
			kind = upstream.KindRateLimited
		}
		// openai.Error prints only the status, so keep the details for the log.
		// The 401 message may quote part of the key and is left out.
		detail := apiErr.Message
		if apiErr.StatusCode == http.StatusUnauthorized {
			detail = ""
		}
		err = fmt.Errorf("%w: type=%q code=%q param=%q %s", err, apiErr.Type, apiErr.Code, apiErr.Param, detail)
	} else if errors.Is(err, context.DeadlineExceeded) {
		kind = upstream.KindTimeout
	}
	return &upstream.Error{Kind: kind, Err: err}
}

// isBillingError reports a 429 caused by our credit or spend limits rather
// than by rate limiting. Waiting does not help with those.
func isBillingError(e *openai.Error) bool {
	if e.Type == "insufficient_quota" {
		return true
	}
	switch e.Code {
	case "insufficient_quota", "credit_balance_exhausted",
		"organization_spend_limit_exceeded", "project_spend_limit_exceeded",
		"api_key_spend_limit_exceeded", "organization_usage_limit_exceeded":
		return true
	}
	return false
}
