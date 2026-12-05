package server

import (
	"context"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"strings"
	"sync"
	"time"

	"github.com/zelenevn/probono/backend/provider-gateway/internal/mirror"
	"github.com/zelenevn/probono/backend/provider-gateway/internal/receipt"
	"github.com/zelenevn/probono/backend/provider-gateway/internal/upstream"
	"github.com/zelenevn/probono/backend/provider-gateway/internal/x402"
)

const (
	callPollInterval = time.Second
	callRetryDelay   = 30 * time.Second
)

type completionWorker struct {
	store  *callStore
	ctx    context.Context
	active sync.Map // key hashes currently being processed
}

// StartCompletions opens the journal and begins recovery. Call before Handler.
// The returned channel closes after ctx ends and the journal is closed.
func (s *Server) StartCompletions(ctx context.Context, path string) (<-chan struct{}, error) {
	store, err := openCallStore(path)
	if err != nil {
		return nil, fmt.Errorf("completion store: %w", err)
	}
	s.calls = &completionWorker{store: store, ctx: ctx}
	done := make(chan struct{})
	go func() {
		defer close(done)
		defer store.db.Close()
		ticker := time.NewTicker(callPollInterval)
		defer ticker.Stop()
		for ctx.Err() == nil {
			s.resumeCalls()
			select {
			case <-ctx.Done():
			case <-ticker.C:
			}
		}
	}()
	return done, nil
}

func (s *Server) resumeCalls() {
	keys, err := s.calls.store.unfinished(s.now())
	if err != nil {
		s.log.Error("could not list pending completions", "err", err)
		return
	}
	for _, key := range keys {
		if s.calls.ctx.Err() != nil {
			return
		}
		if s.slots != nil {
			select {
			case s.slots <- struct{}{}:
			default:
				return
			}
		}
		err := s.workCall(key)
		if s.slots != nil {
			<-s.slots
		}
		if err != nil {
			s.log.Error("could not advance completion", "err", err)
		}
	}
}

func (s *Server) loadCompletion(x *exchange, key [sha256.Size]byte, fingerprint string, body []byte) bool {
	call, err := s.calls.store.get(key)
	if err != nil {
		x.storeError(err)
		return true
	}
	if call == nil {
		return false
	}
	if subtle.ConstantTimeCompare([]byte(call.PaymentFingerprint), []byte(fingerprint)) != 1 {
		x.fail(slog.LevelInfo, "transaction_replay", http.StatusConflict, typeInvalidRequest, codePaymentReplayed, "the original signed payment is required to retrieve this completion")
		return true
	}
	s.writeCompletion(x, call, body)
	return true
}

// Preexisting jobs used the hash of a secret client key and did not retain
// a fingerprint after settlement. They remain accessible with that key.
func (s *Server) loadLegacyCompletion(x *exchange, keys []string, body []byte) bool {
	if s.calls == nil || len(keys) != 1 || len(keys[0]) < 32 || len(keys[0]) > 128 {
		return false
	}
	call, err := s.calls.store.get(sha256.Sum256([]byte(keys[0])))
	if err != nil {
		x.storeError(err)
		return true
	}
	if call == nil || call.PaymentFingerprint != "" {
		return false
	}
	x.w.Header().Set(headerCacheControl, "no-store")
	s.writeCompletion(x, call, body)
	return true
}

func (s *Server) writeCompletion(x *exchange, call *completionCall, body []byte) {
	if len(body) > 0 && sha256.Sum256(body) != call.RequestHash {
		x.fail(slog.LevelInfo, "request_conflict", http.StatusConflict, typeInvalidRequest, codeInvalidRequest, "this payment belongs to a different request body")
		return
	}
	x.add("transaction", call.Transaction)
	switch call.State {
	case callRejected:
		x.paymentRequired(slog.LevelInfo, "settle_rejected", call.Requirements, reasonSettleRejected)
	case callDone:
		if header, ok := paymentResponse(x402.SettleResult{
			Success: true, Transaction: call.Transaction, Network: call.Requirements.Network, Payer: call.Payer,
		}); ok {
			x.w.Header().Set(x402.HeaderResponse, header)
		}
		x.done(slog.LevelInfo, "completion_result", call.Response.Status)
		writeUpstream(x.w, call.Response)
	default:
		status := callPending
		if call.State == callPaid {
			status = "processing"
		}
		x.w.Header().Set("Retry-After", "2")
		x.done(slog.LevelInfo, status, http.StatusAccepted)
		writeJSON(x.w, http.StatusAccepted, map[string]string{"status": status})
	}
}

func (x *exchange) storeError(err error) {
	x.addErr(err)
	x.fail(slog.LevelError, "completion_store_error", http.StatusServiceUnavailable, typeAPI, codeInternal, "completion storage is temporarily unavailable; retry with the original payment")
}

func (s *Server) admitCompletion(x *exchange, key [sha256.Size]byte, call *completionCall) {
	admission, err := s.calls.store.create(key, call)
	if err != nil {
		x.storeError(err)
		return
	}
	if admission == paymentUsed {
		x.fail(slog.LevelInfo, "transaction_replay", http.StatusConflict, typeInvalidRequest, codePaymentReplayed, "this payment was already used")
		return
	}
	if admission == callCreated {
		if err := s.workCall(key); err != nil {
			x.storeError(err)
			return
		}
	}
	s.loadCompletion(x, key, call.PaymentFingerprint, call.Request)
}

func (s *Server) workCall(key [sha256.Size]byte) error {
	if _, active := s.calls.active.LoadOrStore(key, struct{}{}); active {
		return nil
	}
	defer s.calls.active.Delete(key)

	call, err := s.calls.store.get(key)
	if err != nil || call == nil {
		return err
	}
	ctx := s.calls.ctx
	if ctx.Err() != nil || s.now().Before(call.NextAttempt) {
		return nil
	}
	switch call.State {
	case callPrepared, callPending:
		if err := s.confirmCallPayment(ctx, key, call); err != nil {
			return err
		}
	}
	if call.State != callPaid || ctx.Err() != nil {
		return nil
	}

	uctx, cancel := context.WithTimeout(ctx, s.cfg.UpstreamTimeout)
	answer, err := s.u.ChatCompletions(uctx, call.Forwarded)
	cancel()
	if ctx.Err() != nil && err != nil {
		// Service shutdown leaves the paid job available to the next process.
		return nil
	}
	switch {
	case errors.Is(err, context.DeadlineExceeded):
		answer = completionError(http.StatusGatewayTimeout, codeUpstreamTimeout, "the model did not answer in time")
	case err != nil || answer.Status == http.StatusUnauthorized || answer.Status == http.StatusForbidden ||
		answer.Status < 200 || (answer.Status >= 300 && answer.Status < 400) || answer.Status > 599:
		answer = completionError(http.StatusBadGateway, codeUpstreamUnavailable, "the model is unavailable")
	}

	request := call.Request
	call.State = callDone
	call.Response = answer
	call.Request, call.Forwarded = nil, nil
	if err := s.calls.store.save(key, call); err != nil {
		return err
	}

	if answer.Status < 300 && s.receipts != nil {
		if err := s.receipts.Record(receipt.Call{
			Transaction: call.Transaction,
			Model:       call.Model, Amount: call.Requirements.Amount,
			Request: request, Answer: answer.Body, ContentType: answer.ContentType,
		}); err != nil {
			s.log.Error("could not queue completion receipt", "transaction", call.Transaction, "err", clip(err.Error(), maxLogError))
		}
	}
	return nil
}

func completionError(status int, code, message string) upstream.Result {
	body, _ := json.Marshal(errorBody{Error: errorDetail{Type: typeAPI, Code: code, Message: message}})
	return upstream.Result{Status: status, Body: body}
}

func (s *Server) confirmCallPayment(ctx context.Context, key [sha256.Size]byte, call *completionCall) error {
	if call.Requirements.Network != s.cfg.Network {
		call.NextAttempt = s.now().Add(callRetryDelay)
		return s.calls.store.save(key, call)
	}
	first := call.State == callPrepared
	if first {
		if !s.now().Before(call.Expires) {
			return s.rejectCall(key, call)
		}
		call.State = callPending
		call.NotBefore = s.now().Add(-consensusSkew)
		if err := s.calls.store.save(key, call); err != nil {
			return err
		}
	} else {
		// A crashed process may have submitted the transfer successfully.
		if err := s.checkCallPayment(ctx, key, call); err != nil || call.State != callPending || call.Payment == nil {
			return err
		}
	}
	if ctx.Err() != nil {
		return nil
	}

	if call.Payment != nil && s.now().Before(call.Expires) {
		sctx, cancel := context.WithTimeout(ctx, facilitatorTimeout)
		result, err := s.f.Settle(sctx, *call.Payment, call.Requirements)
		cancel()
		switch {
		case err == nil && !result.Success && first && !strings.Contains(strings.ToLower(result.ErrorReason), "duplicate"):
			return s.rejectCall(key, call)
		case err == nil && result.Success:
			id, _, ok := parseTxID(result.Transaction)
			if ok && id == call.Transaction {
				// Acknowledged submission. Check consensus on further attempts.
				call.Payment = nil
			}
		case err != nil:
			s.log.Warn("completion settlement outcome unknown", "transaction", call.Transaction, "err", clip(err.Error(), maxLogError))
		}
		return s.checkCallPayment(ctx, key, call)
	}

	// An expired transaction can still appear in Mirror after an outage.
	call.Payment = nil
	call.NextAttempt = s.now().Add(callRetryDelay)
	return s.calls.store.save(key, call)
}

func (s *Server) checkCallPayment(ctx context.Context, key [sha256.Size]byte, call *completionCall) error {
	cctx, cancel := context.WithTimeout(ctx, s.cfg.ConfirmTimeout)
	err := s.m.Confirm(cctx, mirror.Expect{
		TransactionID: call.Transaction,
		PayTo:         call.Requirements.PayTo, Asset: call.Requirements.Asset, Amount: call.Requirements.Amount,
		NotBefore: call.NotBefore,
	})
	cancel()
	switch {
	case err == nil:
		call.State = callPaid
		call.Payment = nil
		call.NextAttempt = time.Time{}
		return s.calls.store.save(key, call)
	case errors.Is(err, mirror.ErrFailed), errors.Is(err, mirror.ErrMismatch), errors.Is(err, mirror.ErrInvalidExpect):
		return s.rejectCall(key, call)
	default:
		call.NextAttempt = s.now().Add(callRetryDelay)
		return s.calls.store.save(key, call)
	}
}

func (s *Server) rejectCall(key [sha256.Size]byte, call *completionCall) error {
	call.State = callRejected
	call.Payment = nil
	call.Request, call.Forwarded = nil, nil
	return s.calls.store.save(key, call)
}
