// Package indexer asks the indexer what it knows about one payment.
package indexer

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
)

const maxBodyBytes = 1 << 20

// The payment states the indexer gives.
const (
	Settled   = "settled"
	Matched   = "matched"
	Unmatched = "unmatched"
)

// ErrNotFound: the indexer has no payment with the transaction ID. It lists
// only payments out of grant accounts.
var ErrNotFound = errors.New("indexer: payment not found")

// ErrInvalidTxID: the indexer refused the transaction ID.
var ErrInvalidTxID = errors.New("indexer: invalid transaction ID")

// Payment is the part of the indexer's answer the auditor uses.
type Payment struct {
	// TxID is the payment's transaction ID as the indexer writes it: the
	// Mirror Node form without leading zeros in the seconds.
	TxID    string
	GrantID string
	Payee   string
	Status  string
	// Receipt is the receiptMessage object as sent, nil when there is none.
	Receipt json.RawMessage
	// ReceiptTopic is the topic the status was worked out on.
	ReceiptTopic string
}

type Client struct {
	base string
	hc   *http.Client
}

// New returns a client for the indexer at base, a URL without a trailing
// slash.
func New(base string, hc *http.Client) *Client {
	return &Client{base: base, hc: hc}
}

// Payment fetches GET /payments/{txId}. Any error other than ErrNotFound and
// ErrInvalidTxID means the indexer could not be asked or did not answer as
// agreed.
func (c *Client) Payment(ctx context.Context, txID string) (Payment, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, c.base+"/payments/"+txID, nil)
	if err != nil {
		return Payment{}, err
	}
	req.Header.Set("Accept", "application/json")
	resp, err := c.hc.Do(req)
	if err != nil {
		return Payment{}, fmt.Errorf("indexer: %w", err)
	}
	defer resp.Body.Close()
	raw, err := io.ReadAll(io.LimitReader(resp.Body, maxBodyBytes+1))
	if err != nil {
		return Payment{}, fmt.Errorf("indexer: %w", err)
	}
	if len(raw) > maxBodyBytes {
		return Payment{}, errors.New("indexer: the answer is too large")
	}
	switch code := errorCode(raw); {
	case resp.StatusCode == http.StatusOK:
	case resp.StatusCode == http.StatusNotFound && code == "payment_not_found":
		return Payment{}, ErrNotFound
	case resp.StatusCode == http.StatusBadRequest && code == "invalid_tx_id":
		return Payment{}, ErrInvalidTxID
	default:
		// A 404 without the code is an indexer that has no such route, not a
		// payment it does not know.
		return Payment{}, fmt.Errorf("indexer: HTTP %d %s", resp.StatusCode, code)
	}

	var body struct {
		Payment *struct {
			TxID    string `json:"txId"`
			GrantID string `json:"grantId"`
			Payee   string `json:"payee"`
			Status  string `json:"status"`
		} `json:"payment"`
		ReceiptMessage json.RawMessage `json:"receiptMessage"`
		ReceiptTopic   string          `json:"receiptTopic"`
	}
	if err := json.Unmarshal(raw, &body); err != nil || body.Payment == nil {
		return Payment{}, errors.New("indexer: the answer is not the expected JSON")
	}
	p := Payment{
		TxID: body.Payment.TxID, GrantID: body.Payment.GrantID, Payee: body.Payment.Payee,
		Status: body.Payment.Status, ReceiptTopic: body.ReceiptTopic,
	}
	if receipt := bytes.TrimSpace(body.ReceiptMessage); len(receipt) > 0 && !bytes.Equal(receipt, []byte("null")) {
		p.Receipt = receipt
	}
	switch {
	case p.TxID == "" || p.Payee == "" || p.ReceiptTopic == "":
		return Payment{}, errors.New("indexer: the answer lacks txId, payee or receiptTopic")
	case p.Status != Settled && p.Status != Matched && p.Status != Unmatched:
		return Payment{}, fmt.Errorf("indexer: unknown payment status %q", clip(p.Status))
	}
	return p, nil
}

// errorCode reads error.code from an error body, and gives "" for anything
// else.
func errorCode(raw []byte) string {
	var body struct {
		Error struct {
			Code string `json:"code"`
		} `json:"error"`
	}
	if json.Unmarshal(raw, &body) != nil {
		return ""
	}
	return clip(body.Error.Code)
}

func clip(s string) string {
	const limit = 64
	if len(s) > limit {
		return s[:limit]
	}
	return s
}
