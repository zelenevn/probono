package server

import (
	"errors"
	"fmt"
	"strings"

	"github.com/zelenevn/probono/backend/simple-adapter/internal/upstream"
)

// chatRequest is the subset of the OpenAI chat completions request that the
// canonical inference request uses, plus the canonical request's own
// template and maxTokens. Any other field is rejected.
type chatRequest struct {
	Model              string        `json:"model"`
	Messages           []chatMessage `json:"messages"`
	MaxTokens          *int64        `json:"max_tokens"`
	CanonicalMaxTokens *int64        `json:"maxTokens"`
	Template           *string       `json:"template"`
	Seed               *int64        `json:"seed"`
	Temperature        *float64      `json:"temperature"`
	Stream             bool          `json:"stream"`
}

const canonicalTemplate = "chatml"

func (r chatRequest) tokenLimit() *int64 {
	switch {
	case r.MaxTokens == nil:
		return r.CanonicalMaxTokens
	case r.CanonicalMaxTokens == nil:
		return r.MaxTokens
	case *r.CanonicalMaxTokens < *r.MaxTokens:
		return r.CanonicalMaxTokens
	default:
		return r.MaxTokens
	}
}

type chatMessage struct {
	Role    string `json:"role"`
	Content string `json:"content"`
}

type chatResponse struct {
	ID      string       `json:"id"`
	Object  string       `json:"object"`
	Created int64        `json:"created"`
	Model   string       `json:"model"`
	Choices []chatChoice `json:"choices"`
	Usage   chatUsage    `json:"usage"`
}

type chatChoice struct {
	Index        int         `json:"index"`
	Message      chatMessage `json:"message"`
	FinishReason string      `json:"finish_reason"`
}

type chatUsage struct {
	PromptTokens            int64                   `json:"prompt_tokens"`
	CompletionTokens        int64                   `json:"completion_tokens"`
	TotalTokens             int64                   `json:"total_tokens"`
	CompletionTokensDetails completionTokensDetails `json:"completion_tokens_details"`
}

type completionTokensDetails struct {
	ReasoningTokens int64 `json:"reasoning_tokens"`
}

type modelList struct {
	Object string       `json:"object"`
	Data   []modelEntry `json:"data"`
}

// modelEntry follows the OpenAI model object. Created is always 0: the adapter
// does not know when the vendor released a model, and a fixed value keeps the
// list stable.
type modelEntry struct {
	ID      string `json:"id"`
	Object  string `json:"object"`
	Created int64  `json:"created"`
	OwnedBy string `json:"owned_by"`
}

// toUpstream validates the request, picks its route and maps it to an upstream
// request. Leading system messages become the system prompt.
func (r chatRequest) toUpstream(routes map[string]Route, maxTokens int64) (Route, upstream.Request, error) {
	if r.Stream {
		return Route{}, upstream.Request{}, errors.New("stream is not supported")
	}
	route, ok := routes[r.Model]
	if !ok {
		return Route{}, upstream.Request{}, fmt.Errorf("model %q is not available", r.Model)
	}
	if r.Template != nil && *r.Template != canonicalTemplate {
		return Route{}, upstream.Request{}, fmt.Errorf("template %q is not supported; only %q is", *r.Template, canonicalTemplate)
	}
	limit := r.tokenLimit()
	if limit == nil {
		return Route{}, upstream.Request{}, errors.New("max_tokens is required")
	}
	if *limit < 1 || *limit > maxTokens {
		return Route{}, upstream.Request{}, fmt.Errorf("max_tokens must be between 1 and %d", maxTokens)
	}

	req := upstream.Request{
		Model:       route.Model,
		MaxTokens:   *limit,
		Seed:        r.Seed,
		Temperature: r.Temperature,
	}
	var system []string
	for i, m := range r.Messages {
		if strings.TrimSpace(m.Content) == "" {
			return Route{}, upstream.Request{}, fmt.Errorf("messages[%d].content must not be empty", i)
		}
		switch m.Role {
		case "system":
			if len(req.Messages) > 0 {
				return Route{}, upstream.Request{}, fmt.Errorf("messages[%d]: system messages must come before all others", i)
			}
			system = append(system, m.Content)
		case "user":
			req.Messages = append(req.Messages, upstream.Message{Role: upstream.RoleUser, Content: m.Content})
		case "assistant":
			req.Messages = append(req.Messages, upstream.Message{Role: upstream.RoleAssistant, Content: m.Content})
		default:
			return Route{}, upstream.Request{}, fmt.Errorf("messages[%d]: unsupported role %q", i, m.Role)
		}
	}
	if len(req.Messages) == 0 || req.Messages[len(req.Messages)-1].Role != upstream.RoleUser {
		return Route{}, upstream.Request{}, errors.New("the last message must have role user")
	}
	req.System = strings.Join(system, "\n\n")
	return route, req, nil
}
