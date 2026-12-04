// Package x402 holds the x402 v2 wire types and the facilitator client.
package x402

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
)

const (
	HeaderRequired  = "PAYMENT-REQUIRED"  // server to client, 402
	HeaderSignature = "PAYMENT-SIGNATURE" // client to server, retry
	HeaderResponse  = "PAYMENT-RESPONSE"  // server to client, 200
	Version         = 2
)

var errNotImplemented = errors.New("not implemented")

type Requirements struct {
	Scheme            string         `json:"scheme"`  // "exact"
	Network           string         `json:"network"` // "hedera:testnet"
	Asset             string         `json:"asset"`
	Amount            string         `json:"amount"`
	PayTo             string         `json:"payTo"`
	MaxTimeoutSeconds int            `json:"maxTimeoutSeconds"`
	Extra             map[string]any `json:"extra"` // {"feePayer": "0.0.x"}
}

type Resource struct {
	URL         string `json:"url"`
	Description string `json:"description,omitempty"`
	MimeType    string `json:"mimeType,omitempty"`
}

type Required struct {
	X402Version int            `json:"x402Version"`
	Error       string         `json:"error,omitempty"`
	Resource    Resource       `json:"resource"`
	Accepts     []Requirements `json:"accepts"`
}

type Payload struct {
	X402Version int             `json:"x402Version"`
	Resource    *Resource       `json:"resource,omitempty"`
	Accepted    Requirements    `json:"accepted"`
	Payload     json.RawMessage `json:"payload"` // {"transaction": "<base64>"}
}

type VerifyResult struct {
	IsValid        bool   `json:"isValid"`
	InvalidReason  string `json:"invalidReason,omitempty"`
	InvalidMessage string `json:"invalidMessage,omitempty"`
	Payer          string `json:"payer,omitempty"`
}

type SettleResult struct {
	Success      bool   `json:"success"`
	ErrorReason  string `json:"errorReason,omitempty"`
	ErrorMessage string `json:"errorMessage,omitempty"`
	Payer        string `json:"payer,omitempty"`
	Transaction  string `json:"transaction"` // "0.0.x@seconds.nanos"
	Network      string `json:"network"`
}

// EncodeHeader returns the Base64 of v's JSON, the form of all three headers.
func EncodeHeader(v any) (string, error) {
	return "", errNotImplemented
}

// DecodePayload reads a PAYMENT-SIGNATURE header. It rejects versions other
// than 2.
func DecodePayload(header string) (Payload, error) {
	return Payload{}, errNotImplemented
}

// Matches reports whether accepted, the client's copy, equals r in every
// field, Extra included.
func (r Requirements) Matches(accepted Requirements) bool {
	return false
}

// Fingerprint is the SHA-256 hex of the transaction bytes, for the replay
// guard.
func (p Payload) Fingerprint() string {
	return ""
}

// Facilitator calls an x402 facilitator.
type Facilitator struct {
	baseURL string
	hc      *http.Client
}

func NewFacilitator(baseURL string, hc *http.Client) *Facilitator {
	return &Facilitator{baseURL: baseURL, hc: hc}
}

// FeePayer reads the fee payer for network from GET /supported.
func (f *Facilitator) FeePayer(ctx context.Context, network string) (string, error) {
	return "", errNotImplemented
}

func (f *Facilitator) Verify(ctx context.Context, p Payload, r Requirements) (VerifyResult, error) {
	return VerifyResult{}, errNotImplemented
}

func (f *Facilitator) Settle(ctx context.Context, p Payload, r Requirements) (SettleResult, error) {
	return SettleResult{}, errNotImplemented
}
