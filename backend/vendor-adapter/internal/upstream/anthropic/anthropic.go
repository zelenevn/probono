// Package anthropic implements upstream.Client on the Anthropic Messages API.
package anthropic

import (
	"context"
	"errors"
	"net/http"
	"strings"

	"github.com/anthropics/anthropic-sdk-go/v2"
	"github.com/anthropics/anthropic-sdk-go/v2/option"

	"github.com/zelenevn/probono/backend/vendor-adapter/internal/upstream"
)

type Client struct {
	api    anthropic.Client
	effort anthropic.OutputConfigEffort
}

// New builds a client with the given key. Effort is one of low, medium, high,
// xhigh or max; extra options are for tests. The SDK's environment defaults
// are off, so ANTHROPIC_BASE_URL or a local profile cannot redirect the key.
func New(apiKey, effort string, opts ...option.RequestOption) *Client {
	opts = append([]option.RequestOption{
		option.WithoutEnvironmentDefaults(),
		option.WithAPIKey(apiKey),
	}, opts...)
	return &Client{
		api:    anthropic.NewClient(opts...),
		effort: anthropic.OutputConfigEffort(effort),
	}
}

// Complete drops req.Seed and req.Temperature: the Messages API has no seed,
// and current models reject temperature.
func (c *Client) Complete(ctx context.Context, req upstream.Request) (upstream.Response, error) {
	params := anthropic.MessageNewParams{
		Model:        anthropic.Model(req.Model),
		MaxTokens:    req.MaxTokens,
		Messages:     make([]anthropic.MessageParam, 0, len(req.Messages)),
		OutputConfig: anthropic.OutputConfigParam{Effort: c.effort},
	}
	if req.System != "" {
		params.System = []anthropic.TextBlockParam{{Text: req.System}}
	}
	for _, m := range req.Messages {
		block := anthropic.NewTextBlock(m.Content)
		if m.Role == upstream.RoleAssistant {
			params.Messages = append(params.Messages, anthropic.NewAssistantMessage(block))
		} else {
			params.Messages = append(params.Messages, anthropic.NewUserMessage(block))
		}
	}

	msg, err := c.api.Messages.New(ctx, params)
	if err != nil {
		return upstream.Response{}, classify(err)
	}

	var text strings.Builder
	for _, block := range msg.Content {
		if b, ok := block.AsAny().(anthropic.TextBlock); ok {
			text.WriteString(b.Text)
		}
	}
	u := msg.Usage
	return upstream.Response{
		ID:           msg.ID,
		Model:        string(msg.Model),
		Text:         text.String(),
		FinishReason: finishReason(msg.StopReason),
		Usage: upstream.Usage{
			// input_tokens leaves out cached tokens; count them as prompt too.
			PromptTokens:     u.InputTokens + u.CacheCreationInputTokens + u.CacheReadInputTokens,
			CompletionTokens: u.OutputTokens,
			ReasoningTokens:  u.OutputTokensDetails.ThinkingTokens,
		},
	}, nil
}

func finishReason(r anthropic.StopReason) upstream.FinishReason {
	switch r {
	case anthropic.StopReasonMaxTokens, anthropic.StopReasonModelContextWindowExceeded:
		return upstream.FinishLength
	case anthropic.StopReasonRefusal:
		return upstream.FinishContentFilter
	default:
		return upstream.FinishStop
	}
}

func classify(err error) error {
	kind := upstream.KindUnavailable
	if apiErr, ok := errors.AsType[*anthropic.Error](err); ok {
		switch apiErr.StatusCode {
		case http.StatusBadRequest, http.StatusRequestEntityTooLarge:
			kind = upstream.KindBadRequest
		case http.StatusTooManyRequests:
			kind = upstream.KindRateLimited
		}
	} else if errors.Is(err, context.DeadlineExceeded) {
		kind = upstream.KindTimeout
	}
	return &upstream.Error{Kind: kind, Err: err}
}
