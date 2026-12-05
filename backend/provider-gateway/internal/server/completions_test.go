package server

import (
	"context"
	"crypto/sha256"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"testing"
	"time"

	hiero "github.com/hiero-ledger/hiero-sdk-go/v2/sdk"
	"github.com/zelenevn/probono/backend/provider-gateway/internal/mirror"
	"github.com/zelenevn/probono/backend/provider-gateway/internal/upstream"
	"github.com/zelenevn/probono/backend/provider-gateway/internal/x402"
)

func startTestCompletions(t *testing.T, r *rig, path string) func() {
	t.Helper()
	ctx, cancel := context.WithCancel(t.Context())
	done, err := r.s.StartCompletions(ctx, path)
	if err != nil {
		cancel()
		t.Fatal(err)
	}
	stop := func() {
		cancel()
		<-done
	}
	t.Cleanup(stop)
	return stop
}

func signedCompletionPayment(t *testing.T, req x402.Requirements, start time.Time) (string, string) {
	t.Helper()
	payer, err := hiero.AccountIDFromString(testConfig.FeePayer)
	if err != nil {
		t.Fatal(err)
	}
	id := hiero.NewTransactionIDWithValidStart(payer, start)
	key, err := hiero.PrivateKeyGenerateEd25519()
	if err != nil {
		t.Fatal(err)
	}
	tx, err := hiero.NewTransferTransaction().
		SetTransactionID(id).
		SetNodeAccountIDs([]hiero.AccountID{{Account: 3}}).
		SetTransactionValidDuration(120*time.Second).
		AddHbarTransfer(hiero.AccountID{Account: 1001}, hiero.HbarFromTinybar(-1000)).
		AddHbarTransfer(hiero.AccountID{Account: 5005}, hiero.HbarFromTinybar(1000)).
		Freeze()
	if err != nil {
		t.Fatal(err)
	}
	raw, err := tx.Sign(key).ToBytes()
	if err != nil {
		t.Fatal(err)
	}
	signature := payment(t, req, string(raw))
	payload, err := x402.DecodePayload(signature)
	if err != nil {
		t.Fatal(err)
	}
	if got, expires, err := payload.TransferID(); err != nil || got != id.String() {
		t.Fatalf("transfer ID %q, expiry %s, want %q: %v", got, expires, id, err)
	}
	return signature, id.String()
}

func TestCompletionRecoversStoredAnswer(t *testing.T) {
	path := filepath.Join(t.TempDir(), "completions.db")
	first := newRig(t)
	signature, id := signedCompletionPayment(t, first.requirements(smallAmount), first.clock.Now())
	first.f.settle = func() (x402.SettleResult, error) { return settled(id), nil }
	first.u.hook = func(context.Context) error {
		first.wantCalls(1, 1, 1, 1) // The transfer was confirmed before inference.
		return nil
	}
	stop := startTestCompletions(t, first, path)

	wantError(t, first.post("", signature), http.StatusNotFound, codeNotFound)
	wantRequired(t, first.post(smallBody), smallAmount, reasonPaymentRequired)
	answer := first.post(smallBody, signature)
	if answer.Code == http.StatusAccepted {
		answer = waitForPaymentStatus(t, first, signature, http.StatusOK)
	}
	if answer.Code != http.StatusOK || answer.Body.String() != answerBody {
		t.Fatalf("paid response = %d %s", answer.Code, answer.Body)
	}
	stop()

	second := newRig(t)
	second.clock.Advance(time.Hour)
	startTestCompletions(t, second, path)
	replay := second.post("", signature)
	if replay.Code != http.StatusOK || replay.Body.String() != answer.Body.String() ||
		replay.Header().Get(x402.HeaderResponse) != answer.Header().Get(x402.HeaderResponse) ||
		replay.Header().Get(headerContentType) != answer.Header().Get(headerContentType) {
		t.Fatalf("recovered response = %d %s (headers %v)", replay.Code, replay.Body, replay.Header())
	}
	wantError(t, second.post(largeBody, signature), http.StatusConflict, codeInvalidRequest)
	second.wantCalls(0, 0, 0, 0)

	otherSignature, _ := signedCompletionPayment(t, second.requirements(smallAmount), first.clock.Now())
	wantError(t, second.post("", otherSignature), http.StatusConflict, codePaymentReplayed)
	wantError(t, second.post("", id), http.StatusBadRequest, codeInvalidRequest)
	if got := second.post(smallBody, signature); got.Code != http.StatusOK || got.Body.String() != answerBody {
		t.Fatalf("body-preserving retry = %d %s", got.Code, got.Body)
	}
	second.wantCalls(0, 0, 0, 0)
}

func TestCompletionRecoversAmbiguousPayment(t *testing.T) {
	path := filepath.Join(t.TempDir(), "completions.db")
	first := newRig(t)
	signature, id := signedCompletionPayment(t, first.requirements(smallAmount), first.clock.Now())
	first.f.settle = func() (x402.SettleResult, error) { return x402.SettleResult{}, context.DeadlineExceeded }
	first.m.err = mirror.ErrNotConfirmed
	stop := startTestCompletions(t, first, path)
	pending := first.post(smallBody, signature)
	if pending.Code != http.StatusAccepted || !strings.Contains(pending.Body.String(), callPending) {
		t.Fatalf("pending response = %d %s", pending.Code, pending.Body)
	}
	key := completionKey(testConfig.Network, id)
	deadline := time.Now().Add(5 * time.Second)
	for {
		call, err := first.s.calls.store.get(key)
		if err != nil {
			t.Fatal(err)
		}
		if !call.NextAttempt.IsZero() {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("settlement recovery was not scheduled")
		}
		time.Sleep(10 * time.Millisecond)
	}
	if got := first.post(smallBody, signature); got.Code != http.StatusAccepted {
		t.Fatalf("retry while settling = %d %s", got.Code, got.Body)
	}
	first.wantCalls(1, 0, 1, 1)
	stop()

	second := newRig(t)
	second.clock.Advance(callRetryDelay)
	startTestCompletions(t, second, path)
	waitForPaymentStatus(t, second, signature, http.StatusOK)
	second.wantCalls(0, 1, 0, 1)
	if got := second.m.calls[0].TransactionID; got != id {
		t.Fatalf("confirmed transaction = %s, want %s", got, id)
	}
}

func TestCompletionResumesPaidWork(t *testing.T) {
	path := filepath.Join(t.TempDir(), "completions.db")
	first := newRig(t)
	signature, id := signedCompletionPayment(t, first.requirements(smallAmount), first.clock.Now())
	first.f.settle = func() (x402.SettleResult, error) { return settled(id), nil }
	started := make(chan struct{})
	first.u.hook = func(ctx context.Context) error {
		close(started)
		<-ctx.Done()
		return ctx.Err()
	}
	stop := startTestCompletions(t, first, path)
	finished := make(chan struct{})
	go func() {
		defer close(finished)
		first.post(smallBody, signature)
	}()
	select {
	case <-started:
	case <-time.After(5 * time.Second):
		t.Fatal("paid work did not start")
	}
	pending := first.post("", signature)
	if pending.Code != http.StatusAccepted || !strings.Contains(pending.Body.String(), "processing") {
		t.Fatalf("in-flight response = %d %s", pending.Code, pending.Body)
	}
	stop()
	<-finished
	first.wantCalls(1, 1, 1, 1)

	second := newRig(t)
	startTestCompletions(t, second, path)
	waitForPaymentStatus(t, second, signature, http.StatusOK)
	second.wantCalls(0, 1, 0, 0)
}

func TestCompletionRejectedBeforeInference(t *testing.T) {
	path := filepath.Join(t.TempDir(), "completions.db")
	r := newRig(t)
	signature, _ := signedCompletionPayment(t, r.requirements(smallAmount), r.clock.Now())
	r.f.settle = func() (x402.SettleResult, error) {
		return x402.SettleResult{ErrorReason: "insufficient_funds"}, nil
	}
	startTestCompletions(t, r, path)
	rejected := r.post(smallBody, signature)
	if rejected.Code == http.StatusAccepted {
		rejected = waitForPaymentStatus(t, r, signature, http.StatusPaymentRequired)
	}
	wantRequired(t, rejected, smallAmount, reasonSettleRejected)
	wantRequired(t, r.post("", signature), smallAmount, reasonSettleRejected)
	r.wantCalls(1, 0, 1, 0)
}

func TestSameBodyWithDifferentPayments(t *testing.T) {
	r := newRig(t)
	for range 2 {
		signature := r.pay(smallAmount)
		rec := r.post(smallBody, signature)
		if rec.Code != http.StatusOK || rec.Body.String() != answerBody {
			t.Fatalf("paid response = %d %s", rec.Code, rec.Body)
		}
	}
	r.wantCalls(2, 2, 2, 2)
	if r.m.calls[0].TransactionID == r.m.calls[1].TransactionID {
		t.Fatal("two payments used the same transaction ID")
	}
}

func TestLegacyCompletionKeepsItsOriginalCredential(t *testing.T) {
	r := newRig(t)
	signature, id := signedCompletionPayment(t, r.requirements(smallAmount), r.clock.Now())
	const legacyKey = "c45186b0-df99-4996-a2dd-53ef020a90ea"
	created, err := r.s.calls.store.create(sha256.Sum256([]byte(legacyKey)), &completionCall{
		State: callDone, Transaction: id, RequestHash: sha256.Sum256([]byte(smallBody)),
		Requirements: r.requirements(smallAmount),
		Response:     upstream.Result{Status: http.StatusOK, Body: []byte(answerBody)},
	})
	if err != nil || created != callCreated {
		t.Fatalf("seeding legacy completion: %v, %v", created, err)
	}
	wantError(t, r.post("", signature), http.StatusNotFound, codeNotFound)
	wantError(t, r.post(smallBody, signature), http.StatusConflict, codePaymentReplayed)
	req := httptest.NewRequest(http.MethodPost, chatPath, nil)
	req.Header.Set("Idempotency-Key", legacyKey)
	rec := httptest.NewRecorder()
	r.h.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK || rec.Body.String() != answerBody {
		t.Fatalf("legacy response = %d %s", rec.Code, rec.Body)
	}
	r.wantCalls(1, 0, 0, 0)
}

func waitForPaymentStatus(t *testing.T, r *rig, signature string, status int) *httptest.ResponseRecorder {
	t.Helper()
	deadline := time.Now().Add(5 * time.Second)
	for {
		rec := r.post("", signature)
		if rec.Code == status {
			if status == http.StatusOK && rec.Body.String() != answerBody {
				t.Fatalf("recovered completion = %s", rec.Body)
			}
			return rec
		}
		if rec.Code != http.StatusAccepted || time.Now().After(deadline) {
			t.Fatalf("waiting for completion: status %d, body %s", rec.Code, rec.Body)
		}
		time.Sleep(10 * time.Millisecond)
	}
}
