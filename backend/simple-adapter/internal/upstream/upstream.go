// Package upstream defines what the adapter needs from a model vendor.
package upstream

import "context"

type Role string

const (
	RoleUser      Role = "user"
	RoleAssistant Role = "assistant"
)

type Message struct {
	Role    Role
	Content string
}

type Request struct {
	Model    string
	System   string
	Messages []Message
	// MaxTokens caps everything the model generates, reasoning included.
	MaxTokens int64
	// Seed and Temperature come from the canonical request. An adapter passes
	// them on only if its vendor supports them.
	Seed        *int64
	Temperature *float64
}

type FinishReason string

const (
	FinishStop          FinishReason = "stop"
	FinishLength        FinishReason = "length"
	FinishContentFilter FinishReason = "content_filter"
)

type Usage struct {
	PromptTokens     int64
	CompletionTokens int64
	// ReasoningTokens is the part of CompletionTokens spent on reasoning.
	ReasoningTokens int64
}

type Response struct {
	ID string
	// Model is the model the vendor reports it ran.
	Model        string
	Text         string
	FinishReason FinishReason
	Usage        Usage
}

type Client interface {
	Complete(ctx context.Context, req Request) (Response, error)
}

type Kind int

const (
	// KindUnavailable covers vendor outages, network failures and our own
	// misconfiguration (bad key, unknown model).
	KindUnavailable Kind = iota
	// KindBadRequest means the vendor rejected the request itself.
	KindBadRequest
	KindRateLimited
	KindTimeout
)

// Error is a vendor failure. Err may carry the vendor's response body, so it
// is for logs only and never goes back to the caller.
type Error struct {
	Kind Kind
	Err  error
}

func (e *Error) Error() string { return e.Err.Error() }

func (e *Error) Unwrap() error { return e.Err }
