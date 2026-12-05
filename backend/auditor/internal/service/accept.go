package service

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"regexp"
	"strings"

	"github.com/zelenevn/probono/backend/auditor/internal/indexer"
	"github.com/zelenevn/probono/backend/auditor/internal/registry"
	"github.com/zelenevn/probono/backend/auditor/internal/store"
	"github.com/zelenevn/probono/packages/shared"
)

// retryAfter is the Retry-After, in seconds, of a refusal that waiting can
// cure.
const retryAfter = 15

// Refusal is why an audit was not accepted, as the API answers it.
type Refusal struct {
	Status  int
	Code    string
	Message string
	// RetryAfter, when not zero, is sent as the Retry-After header.
	RetryAfter int
}

func (r *Refusal) Error() string { return r.Code + ": " + r.Message }

func refuse(status int, code, format string, args ...any) *Refusal {
	return &Refusal{Status: status, Code: code, Message: fmt.Sprintf(format, args...)}
}

// Submission is the body of POST /audits.
type Submission struct {
	TxID string
	// Request is the canonical inference request as JSON.
	Request json.RawMessage
	// Response is the model's answer exactly as the caller got it.
	Response string
}

var mirrorTxID = regexp.MustCompile(`^(0\.0\.[1-9][0-9]*)-([0-9]{1,19})-([0-9]{9})$`)

// NormalizeTxID returns a Mirror Node transaction ID the way the indexer
// writes it, without leading zeros in the seconds, so one payment has one
// ID. It reports false for anything else, the SDK form with @ included.
func NormalizeTxID(id string) (string, bool) {
	m := mirrorTxID.FindStringSubmatch(id)
	if m == nil {
		return "", false
	}
	seconds := strings.TrimLeft(m[2], "0")
	if seconds == "" {
		seconds = "0"
	}
	return m[1] + "-" + seconds + "-" + m[3], true
}

// Accept checks a reported call against its payment and receipt and stores
// it with its job. created is false when the payment already had an audit,
// which is then returned as it stands.
func (s *Service) Accept(ctx context.Context, sub Submission) (a store.Audit, created bool, err error) {
	txID, ok := NormalizeTxID(sub.TxID)
	if !ok {
		return a, false, refuse(http.StatusBadRequest, "invalid_tx_id", "txId must be a transaction ID in the Mirror Node form, like 0.0.7162784-1796402565-237310203")
	}
	canonical, err := shared.CanonicalRequestJSON(sub.Request)
	if err != nil {
		return a, false, refuse(http.StatusBadRequest, "invalid_request", "request is not the canonical inference request: %s", clip(err.Error()))
	}
	var request shared.InferenceRequest
	if err := json.Unmarshal([]byte(canonical), &request); err != nil {
		return a, false, refuse(http.StatusBadRequest, "invalid_request", "request is not the canonical inference request")
	}
	existing, found, err := s.opt.Store.Audit(ctx, txID)
	if err != nil {
		return a, false, s.internal(txID, err)
	}
	if found {
		return existing, false, nil
	}
	if queued, _, err := s.opt.Store.MessageState(ctx, store.ResultKey(txID)); err != nil {
		return a, false, s.internal(txID, err)
	} else if queued {
		return a, false, alreadyAudited()
	}

	payment, err := s.opt.Payments.Payment(ctx, txID)
	switch {
	case errors.Is(err, indexer.ErrNotFound):
		refusal := refuse(http.StatusPreconditionFailed, "payment_not_indexed", "the payment is not indexed yet, or was not paid from a grant account")
		refusal.RetryAfter = retryAfter
		return a, false, refusal
	case errors.Is(err, indexer.ErrInvalidTxID):
		return a, false, refuse(http.StatusBadRequest, "invalid_tx_id", "the indexer does not take txId as a transaction ID")
	case err != nil:
		s.log.Error("the indexer could not be asked", "tx_id", txID, "err", clip(err.Error()))
		return a, false, refuse(http.StatusServiceUnavailable, "indexer_unavailable", "the indexer could not be asked about the payment")
	}
	// Before the status: a status worked out on another topic says nothing
	// about the topic the verdict would go to.
	if payment.ReceiptTopic != s.opt.Topic {
		s.log.Error("the indexer matches receipts on another topic than the auditor posts to",
			"indexer_topic", clip(payment.ReceiptTopic), "auditor_topic", s.opt.Topic)
		return a, false, refuse(http.StatusServiceUnavailable, "receipt_topic_mismatch",
			"the indexer reads receipts from topic %s, the auditor posts to %s", clip(payment.ReceiptTopic), s.opt.Topic)
	}
	if normalized, ok := NormalizeTxID(payment.TxID); !ok || normalized != txID {
		return a, false, s.unusable(txID, "it names another payment")
	}
	switch payment.Status {
	case indexer.Settled:
		refusal := refuse(http.StatusPreconditionFailed, "receipt_pending", "no receipt yet")
		refusal.RetryAfter = retryAfter
		return a, false, refusal
	case indexer.Unmatched:
		return a, false, refuse(http.StatusPreconditionFailed, "receipt_missing", "no valid receipt came within the receipt window; this is final")
	}
	receipt, receiptJSON, err := decodeReceipt(payment.Receipt)
	if err != nil {
		return a, false, s.unusable(txID, "its receiptMessage is not a usage.receipt: "+err.Error())
	}
	if normalized, ok := NormalizeTxID(receipt.TxID); !ok || normalized != txID {
		return a, false, s.unusable(txID, "its receiptMessage names another payment")
	}

	if shared.SHA256Hex([]byte(canonical)) != receipt.ReqHash {
		return a, false, refuse(http.StatusUnprocessableEntity, "hash_mismatch", "request does not have the receipt's reqHash")
	}
	if shared.ResHash(sub.Response) != receipt.ResHash {
		return a, false, refuse(http.StatusUnprocessableEntity, "hash_mismatch", "response does not have the receipt's resHash")
	}
	if request.Model != receipt.Model || request.Seed != receipt.Seed {
		return a, false, refuse(http.StatusUnprocessableEntity, "receipt_mismatch", "the request's model or seed is not the receipt's")
	}
	provider, known := s.opt.Registry.Providers[receipt.Provider]
	if !known {
		return a, false, refuse(http.StatusUnprocessableEntity, "provider_unknown", "provider %s is not in the auditor's registry", receipt.Provider)
	}
	if provider.Account != payment.Payee {
		return a, false, refuse(http.StatusUnprocessableEntity, "payee_mismatch", "the payment went to %s, not to the account of %s", clip(payment.Payee), receipt.Provider)
	}
	// The adapter to private (vendor) models writes 64 zeros: there is no
	// reference to re-run such a call against.
	if receipt.ModelHash == registry.PrivateModelHash {
		return a, false, refuse(http.StatusUnprocessableEntity, "model_not_audited", "the receipt's modelHash is all zeros: a call to a private model, which is not audited")
	}
	model, known := s.opt.Registry.Models[receipt.ModelHash]
	if !known {
		return a, false, refuse(http.StatusUnprocessableEntity, "model_unknown", "the receipt's modelHash is not in the auditor's registry")
	}
	if model.Name != receipt.Model {
		return a, false, refuse(http.StatusUnprocessableEntity, "model_mismatch", "the receipt's modelHash is registered as %s, the receipt says %s", model.Name, receipt.Model)
	}

	// The audit and its job are one write. The delisting check is part of
	// it, so a delisting cannot slip in between the check and the write.
	created, err = s.opt.Store.AddAudit(ctx, store.NewAudit{
		TxID: txID, Provider: receipt.Provider, Payee: payment.Payee, GrantID: payment.GrantID,
		Model: receipt.Model, ModelHash: receipt.ModelHash,
		Request: []byte(canonical), Response: []byte(sub.Response), Receipt: receiptJSON, ResHash: receipt.ResHash,
	})
	switch {
	case errors.Is(err, store.ErrDelisted):
		return a, false, refuse(http.StatusUnprocessableEntity, "provider_delisted", "provider %s is delisted", receipt.Provider)
	case errors.Is(err, store.ErrAudited):
		return a, false, alreadyAudited()
	case err != nil:
		return a, false, s.internal(txID, err)
	}
	stored, found, err := s.opt.Store.Audit(ctx, txID)
	if err != nil || !found {
		return a, false, s.internal(txID, fmt.Errorf("the stored audit could not be read back: %v", err))
	}
	if created {
		s.log.Info("audit accepted", "tx_id", txID, "provider", stored.Provider, "model", stored.Model, "model_hash", stored.ModelHash)
	}
	return stored, created, nil
}

// alreadyAudited refuses a payment whose audit.result exists without an
// audit: the database was replaced, the topic was not.
func alreadyAudited() *Refusal {
	return refuse(http.StatusConflict, "already_audited", "the payment already has an audit.result on the receipt log")
}

func (s *Service) internal(txID string, err error) *Refusal {
	s.log.Error("the database could not be used", "tx_id", txID, "err", clip(err.Error()))
	return refuse(http.StatusInternalServerError, "internal_error", "the audit could not be stored or read")
}

func (s *Service) unusable(txID, why string) *Refusal {
	s.log.Error("the indexer's answer cannot be used", "tx_id", txID, "why", clip(why))
	return refuse(http.StatusServiceUnavailable, "indexer_unavailable", "the indexer's answer for the payment cannot be used")
}

// decodeReceipt reads the indexer's receiptMessage and returns it with its
// canonical bytes. The object is put into canonical form first: the
// indexer's JSON encoder may have escaped or spaced it differently from the
// bytes on the topic.
func decodeReceipt(raw json.RawMessage) (shared.UsageReceipt, []byte, error) {
	if len(raw) == 0 {
		return shared.UsageReceipt{}, nil, errors.New("there is none")
	}
	decoder := json.NewDecoder(bytes.NewReader(raw))
	decoder.UseNumber()
	var value any
	if err := decoder.Decode(&value); err != nil {
		return shared.UsageReceipt{}, nil, errors.New("not JSON")
	}
	canonical, err := shared.Canonicalize(value)
	if err != nil {
		return shared.UsageReceipt{}, nil, err
	}
	message, err := shared.DecodeMessage([]byte(canonical))
	if err != nil {
		return shared.UsageReceipt{}, nil, err
	}
	receipt, ok := message.(shared.UsageReceipt)
	if !ok {
		return shared.UsageReceipt{}, nil, fmt.Errorf("it is a %s", message.MessageType())
	}
	return receipt, []byte(canonical), nil
}
