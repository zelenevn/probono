package poller

import (
	"context"
	"errors"
	"io"
	"log/slog"
	"slices"
	"testing"
	"time"

	"github.com/zelenevn/probono/backend/indexer/internal/mirror"
	"github.com/zelenevn/probono/backend/indexer/internal/payment"
	"github.com/zelenevn/probono/backend/indexer/internal/receipt"
)

const (
	escrow = "0.0.1001"
	payee  = "0.0.2002"
	usdc   = "0.0.429274"
	topic  = "0.0.11730527"
)

var (
	transfersSource = "transfers:" + escrow + ":" + usdc
	topicSource     = "topic:" + topic
)

// transfer is a token payment of amount from account to payee.
func transfer(id string, consensus int64, account string, amount int64) mirror.Transaction {
	return mirror.Transaction{ID: id, Consensus: consensus, TokenTransfers: []mirror.TokenTransfer{
		{TokenID: usdc, Account: account, Amount: -amount},
		{TokenID: usdc, Account: payee, Amount: amount},
	}}
}

// receiptPayload is a usage.receipt as the gateway posts it, for tx.
func receiptPayload(tx string) []byte {
	return []byte(`{"amount":"10000","model":"m",` +
		`"modelHash":"0000000000000000000000000000000000000000000000000000000000000000",` +
		`"provider":"test.providers.probono.eth",` +
		`"reqHash":"1111111111111111111111111111111111111111111111111111111111111111",` +
		`"resHash":"2222222222222222222222222222222222222222222222222222222222222222",` +
		`"seed":0,"tokensIn":1,"tokensOut":2,"txId":"` + tx + `","type":"usage.receipt","v":1}`)
}

// fakeMirror serves each account's ledger and the topic two entries at a
// time.
type fakeMirror struct {
	ledger map[string][]mirror.Transaction
	topic  []mirror.Message
	// failFor, when set, is an account or topic whose reads return fail.
	failFor string
	fail    error
	reads   []int64
	// messageReads counts reads of the topic.
	messageReads int
	// ingested is what Ingested answers.
	ingested int64
}

func (m *fakeMirror) Transfers(_ context.Context, account string, after int64) (mirror.Page, error) {
	m.reads = append(m.reads, after)
	if account == m.failFor && m.fail != nil {
		return mirror.Page{}, m.fail
	}
	var rest []mirror.Transaction
	for _, tx := range m.ledger[account] {
		if tx.Consensus > after {
			rest = append(rest, tx)
		}
	}
	page := mirror.Page{Last: after, More: len(rest) > 2}
	if page.More {
		rest = rest[:2]
	}
	page.Transactions = rest
	if len(rest) > 0 {
		page.Last = rest[len(rest)-1].Consensus
	}
	return page, nil
}

func (m *fakeMirror) Ingested(context.Context) (int64, error) {
	if m.failFor == "blocks" && m.fail != nil {
		return 0, m.fail
	}
	return m.ingested, nil
}

func (m *fakeMirror) Messages(_ context.Context, topicID string, after int64) (mirror.MessagePage, error) {
	m.messageReads++
	if topicID == m.failFor && m.fail != nil {
		return mirror.MessagePage{}, m.fail
	}
	var rest []mirror.Message
	for _, msg := range m.topic {
		if msg.Sequence > after {
			rest = append(rest, msg)
		}
	}
	page := mirror.MessagePage{Last: after, More: len(rest) > 2}
	if page.More {
		rest = rest[:2]
	}
	page.Messages = rest
	if len(rest) > 0 {
		page.Last = rest[len(rest)-1].Sequence
	}
	return page, nil
}

type fakeStore struct {
	cursors  map[string]int64
	checked  map[string]int64
	payments []payment.Payment
	receipts []receipt.Receipt
	saves    int
	fail     error
}

func newStore() *fakeStore {
	return &fakeStore{cursors: map[string]int64{}, checked: map[string]int64{}}
}

func (s *fakeStore) Cursor(_ context.Context, source string) (int64, error) {
	return s.cursors[source], nil
}

func (s *fakeStore) Save(_ context.Context, source string, position int64, payments []payment.Payment) error {
	if s.fail != nil {
		return s.fail
	}
	s.saves++
	s.cursors[source] = position
	s.payments = append(s.payments, payments...)
	return nil
}

func (s *fakeStore) SaveReceipts(_ context.Context, source string, position int64, receipts []receipt.Receipt) error {
	if s.fail != nil {
		return s.fail
	}
	s.saves++
	s.cursors[source] = position
	s.receipts = append(s.receipts, receipts...)
	return nil
}

func (s *fakeStore) Checked(_ context.Context, source string, at int64) error {
	if s.fail != nil {
		return s.fail
	}
	s.checked[source] = at
	return nil
}

// clock returns 1, 2, 3, ... seconds after the epoch, one step per call.
func clock() func() time.Time {
	var n int64
	return func() time.Time {
		n++
		return time.Unix(n, 0)
	}
}

func newPoller(m *fakeMirror, s *fakeStore, escrow ...string) *Poller {
	p := New(m, s, Config{Escrow: escrow, Asset: usdc, Topic: topic, Interval: time.Hour},
		slog.New(slog.NewTextHandler(io.Discard, nil)))
	p.now = clock()
	return p
}

func txIDs(payments []payment.Payment) []string {
	var ids []string
	for _, p := range payments {
		ids = append(ids, p.TxID)
	}
	return ids
}

func TestPassReadsEveryPageAndMovesTheCursor(t *testing.T) {
	incoming := mirror.Transaction{ID: "tx-in", Consensus: 40, TokenTransfers: []mirror.TokenTransfer{
		{TokenID: usdc, Account: "0.0.3003", Amount: -5},
		{TokenID: usdc, Account: escrow, Amount: 5},
	}}
	m := &fakeMirror{ledger: map[string][]mirror.Transaction{escrow: {
		transfer("tx-1", 10, escrow, 100),
		transfer("tx-2", 20, escrow, 200),
		transfer("tx-3", 30, escrow, 300),
		incoming,
	}}}
	s := newStore()
	p := newPoller(m, s, escrow)

	if !p.pass(context.Background()) {
		t.Fatal("pass did not complete")
	}
	if got := txIDs(s.payments); !slices.Equal(got, []string{"tx-1", "tx-2", "tx-3"}) {
		t.Errorf("payments = %v", got)
	}
	// The cursor passes the incoming transfer although it is not a payment.
	if got := s.cursors[transfersSource]; got != 40 {
		t.Errorf("cursor = %d, want 40", got)
	}
	if !slices.Equal(m.reads, []int64{0, 20}) {
		t.Errorf("reads after %v, want [0 20]", m.reads)
	}

	// Nothing new: one read from the cursor, nothing saved.
	m.reads, s.saves = nil, 0
	if !p.pass(context.Background()) {
		t.Fatal("second pass did not complete")
	}
	if !slices.Equal(m.reads, []int64{40}) || s.saves != 0 || len(s.payments) != 3 {
		t.Errorf("second pass: reads %v, saves %d, payments %d", m.reads, s.saves, len(s.payments))
	}
}

func TestPassKeepsGoingWhenOneAccountFails(t *testing.T) {
	const other = "0.0.1002"
	m := &fakeMirror{
		ledger: map[string][]mirror.Transaction{
			escrow: {transfer("tx-1", 10, escrow, 100)},
			other:  {transfer("tx-2", 20, other, 200)},
		},
		failFor: escrow,
		fail:    errors.New("mirror: HTTP 503"),
	}
	s := newStore()
	p := newPoller(m, s, escrow, other)

	if p.pass(context.Background()) {
		t.Fatal("pass completed although one account failed")
	}
	if got := txIDs(s.payments); !slices.Equal(got, []string{"tx-2"}) {
		t.Errorf("payments = %v, want [tx-2]", got)
	}
	if _, moved := s.cursors[transfersSource]; moved {
		t.Error("the failed account's cursor moved")
	}
	// The receipt log is still read.
	if _, ok := s.checked[topicSource]; !ok {
		t.Error("the receipt log was not read")
	}

	m.fail = nil
	if !p.pass(context.Background()) {
		t.Fatal("pass did not complete after the failure cleared")
	}
	if got := txIDs(s.payments); !slices.Equal(got, []string{"tx-2", "tx-1"}) {
		t.Errorf("payments = %v, want [tx-2 tx-1]", got)
	}
}

func TestPassStopsAnAccountWhenSavingFails(t *testing.T) {
	m := &fakeMirror{ledger: map[string][]mirror.Transaction{escrow: {
		transfer("tx-1", 10, escrow, 100),
		transfer("tx-2", 20, escrow, 200),
		transfer("tx-3", 30, escrow, 300),
	}}}
	s := newStore()
	s.fail = errors.New("store: down")
	p := newPoller(m, s, escrow)

	if p.pass(context.Background()) {
		t.Fatal("pass completed although saving failed")
	}
	// The next page is not read past a page that was not stored.
	if !slices.Equal(m.reads, []int64{0}) {
		t.Errorf("reads after %v, want [0]", m.reads)
	}
}

// The receipt log is read page by page; messages that are not receipts are
// left out and the cursor moves past them. Once it is read to its end, the
// read is recorded with the time the Mirror Node had taken the ledger in to
// before the reads, not this host's clock.
func TestPassReadsTheReceiptLog(t *testing.T) {
	m := &fakeMirror{topic: []mirror.Message{
		{Sequence: 1, Consensus: 101, Payer: payee, Payload: receiptPayload("0.0.7-1-000000001")},
		{Sequence: 2, Consensus: 102, Payer: payee, Payload: []byte(`{"type":"policy.decision"}`)},
		{Sequence: 3, Consensus: 103, Payer: "0.0.6666", Payload: receiptPayload("0.0.7-1-000000001")},
		{Sequence: 4, Consensus: 104, Payer: payee, Payload: []byte(`{"amount":`)},
		{Sequence: 5, Consensus: 105, Payer: payee, Payload: receiptPayload("0.0.7-3-000000001")},
	}, ingested: 7e9}
	s := newStore()
	p := newPoller(m, s)

	if !p.pass(context.Background()) {
		t.Fatal("pass did not complete")
	}
	var got []int64
	for _, r := range s.receipts {
		if r.Topic != topic {
			t.Errorf("receipt %d is on topic %q", r.Sequence, r.Topic)
		}
		got = append(got, r.Sequence)
	}
	// The stranger's copy is stored: whether it counts is the store's call.
	if !slices.Equal(got, []int64{1, 3, 5}) {
		t.Errorf("receipts = %v, want [1 3 5]", got)
	}
	if s.cursors[topicSource] != 5 {
		t.Errorf("cursor = %d, want 5", s.cursors[topicSource])
	}
	if m.messageReads != 3 || s.checked[topicSource] != 7e9 {
		t.Errorf("%d reads, checked at %d; want 3 reads, checked at 7e9", m.messageReads, s.checked[topicSource])
	}

	// Nothing new: the read is recorded again, with the newer time.
	m.ingested = 9e9
	if !p.pass(context.Background()) {
		t.Fatal("second pass did not complete")
	}
	if s.checked[topicSource] != 9e9 || len(s.receipts) != 3 {
		t.Errorf("checked at %d with %d receipts; want 9e9 and 3", s.checked[topicSource], len(s.receipts))
	}
}

// A read of the receipt log that does not reach its end is not recorded, so
// no payment is called unmatched on its strength.
func TestPassRecordsNoReadOfAFailedReceiptLog(t *testing.T) {
	for _, test := range []struct {
		name    string
		mirror  error
		store   error
		failFor string
	}{
		{"the topic read fails", errors.New("mirror: HTTP 503"), nil, topic},
		{"the newest block cannot be read", errors.New("mirror: HTTP 503"), nil, "blocks"},
		{"the store fails", nil, errors.New("store: down"), ""},
	} {
		t.Run(test.name, func(t *testing.T) {
			m := &fakeMirror{
				topic:    []mirror.Message{{Sequence: 1, Consensus: 101, Payer: payee, Payload: receiptPayload("0.0.7-1-000000001")}},
				failFor:  test.failFor,
				fail:     test.mirror,
				ingested: 7e9,
			}
			s := newStore()
			s.fail = test.store
			p := newPoller(m, s)

			if p.pass(context.Background()) {
				t.Fatal("pass completed")
			}
			if at, ok := s.checked[topicSource]; ok {
				t.Errorf("read recorded at %d", at)
			}
			if !p.IndexedAt().IsZero() {
				t.Error("IndexedAt is set")
			}
		})
	}
}

func TestRunSetsIndexedAtAfterAFullPass(t *testing.T) {
	m := &fakeMirror{ledger: map[string][]mirror.Transaction{escrow: {transfer("tx-1", 10, escrow, 100)}}}
	s := newStore()
	p := newPoller(m, s, escrow)
	p.now = time.Now
	if !p.IndexedAt().IsZero() {
		t.Fatal("IndexedAt is set before the first pass")
	}

	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() {
		defer close(done)
		p.Run(ctx)
	}()
	deadline := time.Now().Add(5 * time.Second)
	for p.IndexedAt().IsZero() && time.Now().Before(deadline) {
		time.Sleep(time.Millisecond)
	}
	cancel()
	<-done

	if at := p.IndexedAt(); at.IsZero() || time.Since(at) > time.Minute {
		t.Errorf("IndexedAt = %v", at)
	}
}
