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
	"time"

	"github.com/zelenevn/probono/backend/auditor/internal/audit"
	"github.com/zelenevn/probono/backend/auditor/internal/indexer"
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

// Accept checks a reported call against its payment and receipt and queues
// it. created is false when the payment already had an audit, which is then
// returned as it stands.
func (s *Service) Accept(ctx context.Context, sub Submission) (a audit.Audit, created bool, err error) {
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
	if existing, ok := s.opt.Audits.Get(txID); ok {
		return existing, false, nil
	}
	if refusal := s.alreadyAudited(txID); refusal != nil {
		return a, false, refusal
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
	receipt, err := decodeReceipt(payment.Receipt)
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
	model, known := s.opt.Registry.Models[receipt.ModelHash]
	if !known {
		return a, false, refuse(http.StatusUnprocessableEntity, "model_unknown", "the receipt's modelHash is not in the auditor's registry")
	}
	if model.Name != receipt.Model {
		return a, false, refuse(http.StatusUnprocessableEntity, "model_mismatch", "the receipt's modelHash is registered as %s, the receipt says %s", model.Name, receipt.Model)
	}

	a = audit.Audit{
		TxID: txID, State: audit.Queued, Provider: receipt.Provider, Payee: payment.Payee, GrantID: payment.GrantID,
		Request: request, Response: sub.Response, Receipt: receipt, Reference: model.Reference,
		AcceptedAt: time.Now().UTC(),
	}
	// The lock keeps a delisting from slipping in between the check and the
	// write.
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.table.Get(receipt.Provider).Delisted {
		return a, false, refuse(http.StatusUnprocessableEntity, "provider_delisted", "provider %s is delisted", receipt.Provider)
	}
	stored, added, err := s.opt.Audits.Add(a)
	if err != nil {
		s.log.Error("the audit could not be written", "tx_id", txID, "err", clip(err.Error()))
		return a, false, refuse(http.StatusInternalServerError, "internal_error", "the audit could not be stored")
	}
	if added {
		s.log.Info("audit accepted", "tx_id", txID, "provider", stored.Provider, "model", receipt.Model)
		select {
		case s.wake <- struct{}{}:
		default:
		}
	}
	return stored, added, nil
}

// alreadyAudited refuses a payment whose audit.result exists without an
// audit record: the data directory was lost, the topic was not.
func (s *Service) alreadyAudited(txID string) *Refusal {
	s.mu.Lock()
	defer s.mu.Unlock()
	if verdict, ok := s.verdicts[txID]; ok {
		return refuse(http.StatusConflict, "already_audited", "the payment already has an audit.result (%s) on the receipt log", verdict)
	}
	return nil
}

func (s *Service) unusable(txID, why string) *Refusal {
	s.log.Error("the indexer's answer cannot be used", "tx_id", txID, "why", clip(why))
	return refuse(http.StatusServiceUnavailable, "indexer_unavailable", "the indexer's answer for the payment cannot be used")
}

// decodeReceipt reads the indexer's receiptMessage. The object is put into
// canonical form first: the indexer's JSON encoder may have escaped or
// spaced it differently from the bytes on the topic.
func decodeReceipt(raw json.RawMessage) (shared.UsageReceipt, error) {
	if len(raw) == 0 {
		return shared.UsageReceipt{}, errors.New("there is none")
	}
	decoder := json.NewDecoder(bytes.NewReader(raw))
	decoder.UseNumber()
	var value any
	if err := decoder.Decode(&value); err != nil {
		return shared.UsageReceipt{}, errors.New("not JSON")
	}
	canonical, err := shared.Canonicalize(value)
	if err != nil {
		return shared.UsageReceipt{}, err
	}
	message, err := shared.DecodeMessage([]byte(canonical))
	if err != nil {
		return shared.UsageReceipt{}, err
	}
	receipt, ok := message.(shared.UsageReceipt)
	if !ok {
		return shared.UsageReceipt{}, fmt.Errorf("it is a %s", message.MessageType())
	}
	return receipt, nil
}
