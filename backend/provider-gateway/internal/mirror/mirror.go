// Package mirror confirms a settled payment on the Hedera Mirror Node.
package mirror

import (
	"context"
	"errors"
	"net/http"
)

// Expect is the payment the Mirror Node must show.
type Expect struct {
	TransactionID string // "0.0.x@seconds.nanos", from SettleResult.Transaction
	PayTo         string
	Asset         string // "0.0.0" is HBAR, otherwise a token ID
	Amount        string // smallest units
}

type Client struct {
	baseURL string
	hc      *http.Client
}

func New(baseURL string, hc *http.Client) *Client {
	return &Client{baseURL: baseURL, hc: hc}
}

// Confirm polls until the Mirror Node shows the transaction as SUCCESS with
// the expected payee credit, or ctx ends.
func (c *Client) Confirm(ctx context.Context, want Expect) error {
	return errors.New("not implemented")
}
