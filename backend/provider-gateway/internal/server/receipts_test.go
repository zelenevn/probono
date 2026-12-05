package server

import (
	"errors"
	"fmt"
	"net/http"
	"reflect"
	"strings"
	"testing"

	"github.com/zelenevn/probono/backend/provider-gateway/internal/mirror"
	"github.com/zelenevn/probono/backend/provider-gateway/internal/receipt"
)

type fakeReceipts struct {
	calls  []receipt.Call
	err    error
	health error
}

func (f *fakeReceipts) Health() error {
	return f.health
}

func (f *fakeReceipts) Record(call receipt.Call) error {
	f.calls = append(f.calls, call)
	return f.err
}

// newReceiptRig is a rig whose server posts receipts.
func newReceiptRig(t *testing.T) (*rig, *fakeReceipts) {
	r := newRig(t)
	receipts := &fakeReceipts{}
	r.s.PostReceipts(receipts)
	r.h = r.s.Handler()
	return r, receipts
}

func TestServedCallIsRecorded(t *testing.T) {
	r, receipts := newReceiptRig(t)
	if rec := r.post(smallBody, r.pay(smallAmount)); rec.Code != http.StatusOK || rec.Body.String() != answerBody {
		t.Fatalf("status = %d, body = %s", rec.Code, rec.Body)
	}
	want := receipt.Call{
		Transaction: fmt.Sprintf("0.0.1001@%d.1", testNow),
		Model:       "gemma",
		Amount:      smallAmount,
		// What the caller sent and what it got.
		Request:     []byte(smallBody),
		Answer:      []byte(answerBody),
		ContentType: "application/json; charset=utf-8",
	}
	if len(receipts.calls) != 1 || !reflect.DeepEqual(receipts.calls[0], want) {
		t.Errorf("recorded %+v\nwant     %+v", receipts.calls, want)
	}
	if !strings.Contains(r.logs.String(), `"receipt":"queued"`) {
		t.Errorf("log = %s", r.logs)
	}
}

// The request is recorded as the caller sent it, not as it was forwarded with
// a limit added.
func TestRecordedRequestIsTheCallers(t *testing.T) {
	r, receipts := newReceiptRig(t)
	if rec := r.post(noLimitBody, r.pay(largeAmount)); rec.Code != http.StatusOK {
		t.Fatalf("status = %d, body = %s", rec.Code, rec.Body)
	}
	if len(receipts.calls) != 1 || string(receipts.calls[0].Request) != noLimitBody {
		t.Errorf("recorded %+v", receipts.calls)
	}
	if string(r.u.chats[0]) == noLimitBody {
		t.Error("the forwarded body was expected to differ from the caller's")
	}
}

// A paid answer is not withheld because its receipt could not be queued.
func TestReceiptFailureStillServes(t *testing.T) {
	r, receipts := newReceiptRig(t)
	receipts.err = errors.New("disk full")
	if rec := r.post(smallBody, r.pay(smallAmount)); rec.Code != http.StatusOK || rec.Body.String() != answerBody {
		t.Fatalf("status = %d, body = %s", rec.Code, rec.Body)
	}
	log := r.logs.String()
	if !strings.Contains(log, `"level":"ERROR"`) || !strings.Contains(log, `"receipt_err":"disk full"`) || !strings.Contains(log, `"outcome":"served"`) {
		t.Errorf("log = %s", log)
	}
}

func TestNoReceiptWithoutAServedCall(t *testing.T) {
	r, receipts := newReceiptRig(t)
	r.post(smallBody)
	r.m.err = fmt.Errorf("%w: late", mirror.ErrNotConfirmed)
	wantError(t, r.post(smallBody, r.pay(smallAmount)), http.StatusBadGateway, codePaymentUnconfirmed)
	r.m.err = nil
	r.u.set(r.u.result, errors.New("upstream down"))
	wantError(t, r.post(smallBody, r.pay(smallAmount)), http.StatusBadGateway, codeUpstreamUnavailable)
	if len(receipts.calls) != 0 {
		t.Errorf("recorded %+v", receipts.calls)
	}
}

func TestHealthzShowsTheReceiptDatabase(t *testing.T) {
	r, receipts := newReceiptRig(t)
	rec := r.get("/healthz")
	if rec.Code != http.StatusOK || rec.Body.String() != "ok\n" {
		t.Errorf("healthy: GET /healthz = %d %q", rec.Code, rec.Body)
	}
	receipts.health = errors.New("receipts: the database is not available; 2 receipts are held in memory")
	rec = r.get("/healthz")
	if rec.Code != http.StatusOK || rec.Body.String() != "degraded: receipts: the database is not available; 2 receipts are held in memory\n" {
		t.Errorf("degraded: GET /healthz = %d %q", rec.Code, rec.Body)
	}
	if rec := r.post(smallBody, r.pay(smallAmount)); rec.Code != http.StatusOK || rec.Body.String() != answerBody {
		t.Errorf("degraded: paid call = %d %s", rec.Code, rec.Body)
	}
}
