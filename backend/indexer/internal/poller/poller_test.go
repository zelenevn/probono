package poller

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"reflect"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/zelenevn/probono/backend/indexer/internal/grant"
	"github.com/zelenevn/probono/backend/indexer/internal/mirror"
	"github.com/zelenevn/probono/backend/indexer/internal/receipt"
	"github.com/zelenevn/probono/backend/indexer/internal/store"
	"github.com/zelenevn/probono/backend/indexer/internal/transfer"
)

const (
	// wallet is the account of the grant walletGrant, and payee an account
	// paid from it.
	wallet      = "0.0.1001"
	walletGrant = "grant-1001"
	payee       = "0.0.2002"
	usdc        = "0.0.429274"
	topic       = "0.0.11730527"
	// facilitator pays the fee of a payment.
	facilitator = "0.0.7162784"
	// feed is the request feed, operator the policy signer's operator and lab
	// the account a lab posts its requests from.
	feed     = "0.0.11726411"
	operator = "0.0.11700642"
	lab      = "0.0.11728963"
	lag      = 30 * time.Second
)

var (
	transfersSource = "transfers:" + wallet + ":" + usdc
	topicSource     = "topic:" + topic
	feedSource      = "feed:" + feed + ":" + operator
)

// paid is a token payment of amount from account to payee.
func paid(id string, consensus int64, account string, amount int64) mirror.Transaction {
	return mirror.Transaction{ID: id, Consensus: consensus, TokenTransfers: []mirror.TokenTransfer{
		{TokenID: usdc, Account: account, Amount: -amount},
		{TokenID: usdc, Account: payee, Amount: amount},
	}}
}

// live and finished are grants' accounts as the store lists them, made at
// consensus time 5; a finished grant finished at consensus time 6, so its
// account is settled by a read in a pass that begins at settledAt or later.
func live(grantID, account string) store.GrantAccount {
	return store.GrantAccount{GrantID: grantID, Account: account, Created: 5, Live: true}
}

func finished(grantID, account string) store.GrantAccount {
	return store.GrantAccount{GrantID: grantID, Account: account, Created: 5, Finished: 6}
}

var settledAt = time.Unix(0, 6).Add(lag)

// receiptPayload is a usage.receipt as the gateway posts it, for tx.
func receiptPayload(tx string) []byte {
	return []byte(`{"amount":"10000","model":"m",` +
		`"modelHash":"0000000000000000000000000000000000000000000000000000000000000000",` +
		`"provider":"test.providers.probono.eth",` +
		`"reqHash":"1111111111111111111111111111111111111111111111111111111111111111",` +
		`"resHash":"2222222222222222222222222222222222222222222222222222222222222222",` +
		`"seed":0,"tokensIn":1,"tokensOut":2,"txId":"` + tx + `","type":"usage.receipt","v":1}`)
}

// requestPayload is a grant.request as a lab posts it, for the grant ID and
// account.
func requestPayload(grantID, account string) []byte {
	payload := []byte(`{"account":"` + account + `","budget":"20000","fundBy":1796392307,"grantId":"` + grantID + `",` +
		`"lab":"lab-signer-test.probono.eth",` +
		`"plan":[{"calls":2,"model":"test-model","provider":"node-1.probono.eth","unitPrice":"10000"}],` +
		`"specHash":"cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc",` +
		`"specUri":"https://example.org/specs/signer-network-test.md","spendBy":1796395907,` +
		`"title":"Policy signer network test","type":"grant.request","v":1}`)
	if _, err := grant.ParseRequest(payload); err != nil {
		panic(fmt.Sprintf("requestPayload(%q, %q): %v", grantID, account, err))
	}
	return payload
}

// resultPayload is a grant.result for the grant ID.
func resultPayload(grantID string) []byte {
	return noticePayload(`{"grantId":"` + grantID + `",` +
		`"resultHash":"e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5",` +
		`"resultUri":"https://example.org/results/protein-fold-01.json","type":"grant.result","v":1}`)
}

// closedPayload is a grant.closed for the grant ID.
func closedPayload(grantID string) []byte {
	return noticePayload(`{"grantId":"` + grantID + `","refunds":[{"amount":"10000","to":"0.0.11700992",` +
		`"txId":"0.0.11700642-1796375104-992618021"}],"spent":"190000","type":"grant.closed","v":1}`)
}

func noticePayload(s string) []byte {
	if _, err := grant.ParseNotice([]byte(s)); err != nil {
		panic(fmt.Sprintf("noticePayload(%s): %v", s, err))
	}
	return []byte(s)
}

// origin is how the operator opens a grant's account for the lab.
func origin(grantID, account string) mirror.Origin {
	return mirror.Origin{
		Account:      account,
		Memo:         grant.AccountMemo(grantID),
		Created:      1796390506253854104,
		CreationTxID: operator + "-1796390501-487525582",
		Creator:      operator,
		CreationMemo: "probono:grant:" + grantID + " lab:" + lab,
	}
}

// fakeMirror serves each account's ledger, the receipt log and the request
// feed two entries at a time.
type fakeMirror struct {
	ledger map[string][]mirror.Transaction
	topic  []mirror.Message
	feed   []mirror.Message
	// feedFrom, when set, is the first read of the feed that shows its
	// messages; the reads before it find it empty.
	feedFrom int
	// origins are the accounts the Mirror Node shows; it does not know any
	// other.
	origins map[string]mirror.Origin
	// failFor, when set, is an account or topic whose reads return fail.
	failFor string
	fail    error
	// reads are the times each account's transfers were read after.
	reads map[string][]int64
	// messageReads counts reads of each topic.
	messageReads map[string]int
	// originReads are the accounts AccountOrigin was asked for, in order.
	originReads []string
	// calls are the sources read, in order: "transfers", "blocks", the
	// topic's ID or the account's.
	calls []string
	// ingested is what Ingested answers.
	ingested int64
}

func (m *fakeMirror) Transfers(_ context.Context, account string, after int64) (mirror.Page, error) {
	if m.reads == nil {
		m.reads = map[string][]int64{}
	}
	m.reads[account] = append(m.reads[account], after)
	m.calls = append(m.calls, "transfers")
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
	m.calls = append(m.calls, "blocks")
	if m.failFor == "blocks" && m.fail != nil {
		return 0, m.fail
	}
	return m.ingested, nil
}

func (m *fakeMirror) Messages(_ context.Context, topicID string, after int64) (mirror.MessagePage, error) {
	if m.messageReads == nil {
		m.messageReads = map[string]int{}
	}
	m.messageReads[topicID]++
	m.calls = append(m.calls, topicID)
	if topicID == m.failFor && m.fail != nil {
		return mirror.MessagePage{}, m.fail
	}
	messages := m.topic
	if topicID == feed {
		messages = m.feed
		if m.messageReads[feed] < m.feedFrom {
			messages = nil
		}
	}
	var rest []mirror.Message
	for _, msg := range messages {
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

func (m *fakeMirror) AccountOrigin(_ context.Context, account string) (mirror.Origin, error) {
	m.originReads = append(m.originReads, account)
	m.calls = append(m.calls, account)
	if account == m.failFor && m.fail != nil {
		return mirror.Origin{}, m.fail
	}
	found, ok := m.origins[account]
	if !ok {
		return mirror.Origin{}, fmt.Errorf("%w: %s", mirror.ErrNoAccount, account)
	}
	return found, nil
}

type fakeStore struct {
	cursors   map[string]int64
	checked   map[string]int64
	transfers []transfer.Transfer
	receipts  []receipt.Receipt
	grants    []grant.Grant
	notices   []grant.Notice
	saves     int
	// accounts are the grants' accounts GrantAccounts lists first; it then
	// lists the account of each grant SaveFeed stored, as live.
	accounts []store.GrantAccount
	// views are the views GrantAccounts was asked for, and listFail, when
	// set, is what it returns.
	views    []store.GrantView
	listFail error
	// feedSaves are the positions the feed's cursor was saved at.
	feedSaves []int64
	fail      error
	// passes, when set, is told of each read of the receipt log recorded.
	passes chan struct{}
}

func newStore() *fakeStore {
	return &fakeStore{cursors: map[string]int64{}, checked: map[string]int64{}}
}

func (s *fakeStore) Cursor(_ context.Context, source string) (int64, error) {
	return s.cursors[source], nil
}

func (s *fakeStore) SaveTransfers(_ context.Context, source string, position int64, transfers []transfer.Transfer) error {
	if s.fail != nil {
		return s.fail
	}
	s.saves++
	s.cursors[source] = position
	s.transfers = append(s.transfers, transfers...)
	return nil
}

func (s *fakeStore) GrantAccounts(_ context.Context, v store.GrantView) ([]store.GrantAccount, error) {
	s.views = append(s.views, v)
	if s.listFail != nil {
		return nil, s.listFail
	}
	accounts := slices.Clone(s.accounts)
	for _, g := range s.grants {
		accounts = append(accounts, store.GrantAccount{GrantID: g.GrantID, Account: g.Account, Created: g.AccountCreated, Live: true})
	}
	return accounts, nil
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
	if s.passes != nil {
		select {
		case s.passes <- struct{}{}:
		default:
		}
	}
	return nil
}

// SaveFeed keeps the first grant for a grant ID or account of an operator,
// as the store does.
func (s *fakeStore) SaveFeed(ctx context.Context, source string, position int64, grants []grant.Grant, notices []grant.Notice) error {
	if s.fail != nil {
		return s.fail
	}
	s.saves++
	s.feedSaves = append(s.feedSaves, position)
	s.cursors[source] = position
	for _, g := range grants {
		creator, _, _ := strings.Cut(g.CreationTxID, "-")
		if taken, _ := s.GrantTaken(ctx, g.Topic, creator, g.GrantID, g.Account); !taken {
			s.grants = append(s.grants, g)
		}
	}
	s.notices = append(s.notices, notices...)
	return nil
}

func (s *fakeStore) GrantTaken(_ context.Context, topic, operator, grantID, account string) (bool, error) {
	if s.fail != nil {
		return false, s.fail
	}
	return slices.ContainsFunc(s.grants, func(g grant.Grant) bool {
		return g.Topic == topic && strings.HasPrefix(g.CreationTxID, operator+"-") &&
			(g.GrantID == grantID || g.Account == account)
	}), nil
}

// clock returns 1, 2, 3, ... seconds after the epoch, one step per call.
func clock() func() time.Time {
	return clockFrom(time.Unix(1, 0))
}

// clockFrom returns start, then a second more each call.
func clockFrom(start time.Time) func() time.Time {
	next := start
	return func() time.Time {
		now := next
		next = next.Add(time.Second)
		return now
	}
}

func newPoller(m *fakeMirror, s *fakeStore) *Poller {
	p := New(m, s, Config{
		Asset:    usdc,
		Topic:    topic,
		Feed:     feed,
		Operator: operator,
		Lookups:  100,
		Lag:      lag,
		Interval: time.Hour,
	}, slog.New(slog.NewTextHandler(io.Discard, nil)))
	p.now = clock()
	return p
}

// logTo sends the poller's log to a buffer, to see what it said.
func logTo(p *Poller) *bytes.Buffer {
	var b bytes.Buffer
	p.log = slog.New(slog.NewTextHandler(&b, nil))
	return &b
}

func grantSequences(grants []grant.Grant) []int64 {
	var seqs []int64
	for _, g := range grants {
		seqs = append(seqs, g.Sequence)
	}
	return seqs
}

func noticeSequences(notices []grant.Notice) []int64 {
	var seqs []int64
	for _, n := range notices {
		seqs = append(seqs, n.Sequence)
	}
	return seqs
}

// at is a clock that stands still at t.
func at(t time.Time) func() time.Time {
	return func() time.Time { return t }
}

func txIDs(transfers []transfer.Transfer) []string {
	var ids []string
	for _, t := range transfers {
		ids = append(ids, t.TxID)
	}
	return ids
}

func TestPassReadsEveryPageAndMovesTheCursor(t *testing.T) {
	incoming := mirror.Transaction{ID: "tx-in", Consensus: 40, TokenTransfers: []mirror.TokenTransfer{
		{TokenID: usdc, Account: "0.0.3003", Amount: -5},
		{TokenID: usdc, Account: wallet, Amount: 5},
	}}
	m := &fakeMirror{ledger: map[string][]mirror.Transaction{wallet: {
		paid("tx-1", 10, wallet, 100),
		paid("tx-2", 20, wallet, 200),
		paid("tx-3", 30, wallet, 300),
		incoming,
	}}}
	s := newStore()
	s.accounts = []store.GrantAccount{live(walletGrant, wallet)}
	p := newPoller(m, s)

	if _, ok := p.pass(context.Background()); !ok {
		t.Fatal("pass did not complete")
	}
	if got := txIDs(s.transfers); !slices.Equal(got, []string{"tx-1", "tx-2", "tx-3", "tx-in"}) {
		t.Errorf("transfers = %v", got)
	}
	if got := s.cursors[transfersSource]; got != 40 {
		t.Errorf("cursor = %d, want 40", got)
	}
	// The first read starts just before the account was made.
	if got := m.reads[wallet]; !slices.Equal(got, []int64{4, 20}) {
		t.Errorf("reads after %v, want [4 20]", got)
	}

	// Nothing new: one read from the cursor, nothing saved.
	m.reads, s.saves = nil, 0
	if _, ok := p.pass(context.Background()); !ok {
		t.Fatal("second pass did not complete")
	}
	if got := m.reads[wallet]; !slices.Equal(got, []int64{40}) || s.saves != 0 || len(s.transfers) != 4 {
		t.Errorf("second pass: reads %v, saves %d, transfers %d", got, s.saves, len(s.transfers))
	}
}

// A grant's account is read from just before it was made, not from the start
// of the ledger, which the Mirror Node would search 60 days at a time. A
// grant the pass finds on the feed has its account read in the same pass.
func TestPassReadsAGrantAccountFromItsCreation(t *testing.T) {
	const (
		grantID = "grant-bf5599b2d4d33f01"
		account = "0.0.11728969"
		created = 1796390506253854104
	)
	credit := mirror.Transaction{ID: operator + "-1796390510-000000001", Consensus: created + 5e9,
		TokenTransfers: []mirror.TokenTransfer{
			{TokenID: usdc, Account: operator, Amount: -10000},
			{TokenID: usdc, Account: account, Amount: 10000},
		}}
	m := &fakeMirror{
		feed:    []mirror.Message{{Sequence: 1, Consensus: created + 1e9, Payer: lab, Payload: requestPayload(grantID, account)}},
		origins: map[string]mirror.Origin{account: origin(grantID, account)},
		ledger:  map[string][]mirror.Transaction{account: {credit}},
	}
	s := newStore()
	p := newPoller(m, s)

	if _, ok := p.pass(context.Background()); !ok {
		t.Fatal("pass did not complete")
	}
	if got := m.reads[account]; !slices.Equal(got, []int64{created - 1}) {
		t.Errorf("reads after %v, want [%d]", got, int64(created-1))
	}
	source := store.TransfersSource(account, usdc)
	if got := txIDs(s.transfers); !slices.Equal(got, []string{credit.ID}) || s.cursors[source] != credit.Consensus {
		t.Errorf("transfers = %v, cursor %d; want [%s], %d", got, s.cursors[source], credit.ID, credit.Consensus)
	}

	// From then on the account is read from its cursor.
	if _, ok := p.pass(context.Background()); !ok {
		t.Fatal("second pass did not complete")
	}
	if got := m.reads[account]; !slices.Equal(got, []int64{created - 1, credit.Consensus}) {
		t.Errorf("reads after %v, want [%d %d]", got, int64(created-1), credit.Consensus)
	}
}

// Every transfer that moves a grant account's balance in the asset is stored,
// what it is is decided when it is read: a contribution, a payment whose fee
// the facilitator paid, a refund the operator sent. A transfer that does not
// move the account's balance in the asset is passed over.
func TestPassStoresEveryTransferOfAGrantAccount(t *testing.T) {
	const donor = "0.0.11700992"
	contribution := mirror.Transaction{ID: donor + "-1796390510-000000001", Consensus: 10, Memo: "for grant-1001",
		TokenTransfers: []mirror.TokenTransfer{
			{TokenID: usdc, Account: donor, Amount: -30000},
			{TokenID: usdc, Account: wallet, Amount: 30000},
		}}
	payment := mirror.Transaction{ID: facilitator + "-1796390520-000000002", Consensus: 20,
		Transfers: []mirror.Transfer{{Account: facilitator, Amount: -1000}, {Account: "0.0.98", Amount: 1000}},
		TokenTransfers: []mirror.TokenTransfer{
			{TokenID: usdc, Account: wallet, Amount: -10000},
			{TokenID: usdc, Account: payee, Amount: 10000},
		}}
	refund := mirror.Transaction{ID: operator + "-1796390530-000000003", Consensus: 30, Memo: "refund",
		TokenTransfers: []mirror.TokenTransfer{
			{TokenID: usdc, Account: wallet, Amount: -20000},
			{TokenID: usdc, Account: donor, Amount: 20000},
		}}
	hbarOnly := mirror.Transaction{ID: donor + "-1796390540-000000004", Consensus: 40,
		Transfers: []mirror.Transfer{{Account: donor, Amount: -100}, {Account: wallet, Amount: 100}}}
	otherToken := mirror.Transaction{ID: wallet + "-1796390550-000000005", Consensus: 50,
		TokenTransfers: []mirror.TokenTransfer{
			{TokenID: "0.0.456858", Account: wallet, Amount: -1},
			{TokenID: "0.0.456858", Account: payee, Amount: 1},
		}}
	m := &fakeMirror{ledger: map[string][]mirror.Transaction{wallet: {contribution, payment, refund, hbarOnly, otherToken}}}
	s := newStore()
	s.accounts = []store.GrantAccount{live(walletGrant, wallet)}
	p := newPoller(m, s)

	if _, ok := p.pass(context.Background()); !ok {
		t.Fatal("pass did not complete")
	}
	want := []transfer.Transfer{
		{Account: wallet, TxID: contribution.ID, Consensus: 10, FeePayer: donor, Asset: usdc, Amount: 30000,
			Memo: "for grant-1001", Others: []transfer.Movement{{Account: donor, Amount: -30000}}},
		{Account: wallet, TxID: payment.ID, Consensus: 20, FeePayer: facilitator, Asset: usdc, Amount: -10000,
			Others: []transfer.Movement{{Account: payee, Amount: 10000}}},
		{Account: wallet, TxID: refund.ID, Consensus: 30, FeePayer: operator, Asset: usdc, Amount: -20000,
			Memo: "refund", Others: []transfer.Movement{{Account: donor, Amount: 20000}}},
	}
	if !reflect.DeepEqual(s.transfers, want) {
		t.Errorf("transfers = %+v\nwant %+v", s.transfers, want)
	}
	// The cursor passes what is not a transfer in the asset.
	if got := s.cursors[transfersSource]; got != 50 {
		t.Errorf("cursor = %d, want 50", got)
	}
}

// A live grant's account is read on every pass, a settled finished one's on
// the first pass after a start and every tenth after it. Whether a grant is
// live is judged at the start of the pass, for the feed and operator of the
// config.
func TestPassReadsTheSettledAccountsOfFinishedGrantsEveryTenthPass(t *testing.T) {
	const ended = "0.0.1003"
	m := &fakeMirror{}
	s := newStore()
	s.accounts = []store.GrantAccount{finished("grant-1003", ended), live(walletGrant, wallet)}
	p := newPoller(m, s)
	p.now = clockFrom(settledAt)

	for pass := range 21 {
		liveReads, endedReads := len(m.reads[wallet]), len(m.reads[ended])
		started, ok := p.pass(context.Background())
		if !ok {
			t.Fatalf("pass %d did not complete", pass)
		}
		if len(m.reads[wallet]) != liveReads+1 {
			t.Errorf("pass %d did not read the live grant's account", pass)
		}
		if read, want := len(m.reads[ended]) > endedReads, pass%10 == 0; read != want {
			t.Errorf("pass %d read the finished grant's account: %v, want %v", pass, read, want)
		}
		v := s.views[len(s.views)-1]
		if v.Feed != feed || v.Operator != operator || !v.Now.Equal(started) {
			t.Errorf("pass %d listed accounts for %+v; want feed %s, operator %s, now %v", pass, v, feed, operator, started)
		}
	}
	if len(s.views) != 21 {
		t.Errorf("accounts listed %d times in 21 passes", len(s.views))
	}
}

// A grant closed between two passes has its account read on the next pass,
// though it is no tenth pass, and on every pass after it until one that began
// Lag after the close has read it: a refund made just before the close may
// reach the Mirror Node's cluster only after the close is stored. From then
// on it is read every tenth pass.
func TestPassReadsAClosedGrantsAccountUntilItSettles(t *testing.T) {
	const donor = "0.0.11700992"
	closed := time.Unix(1000, 0)
	refund := mirror.Transaction{ID: operator + "-999-000000001", Consensus: closed.UnixNano() - 1, TokenTransfers: []mirror.TokenTransfer{
		{TokenID: usdc, Account: wallet, Amount: -10000},
		{TokenID: usdc, Account: donor, Amount: 10000},
	}}
	m := &fakeMirror{ledger: map[string][]mirror.Transaction{}}
	s := newStore()
	p := newPoller(m, s)

	for pass := range 21 {
		// The passes begin ten seconds apart, the first before the close and
		// the fifth Lag after it.
		started := closed.Add(time.Duration(pass-1) * 10 * time.Second)
		p.now = at(started)
		account := live(walletGrant, wallet)
		if !started.Before(closed) {
			account.Live, account.Finished = false, closed.UnixNano()
		}
		s.accounts = []store.GrantAccount{account}
		if pass == 3 {
			m.ledger[wallet] = []mirror.Transaction{refund}
		}
		before := len(m.reads[wallet])
		if _, ok := p.pass(context.Background()); !ok {
			t.Fatalf("pass %d did not complete", pass)
		}
		if read, want := len(m.reads[wallet]) > before, pass <= 4 || pass%10 == 0; read != want {
			t.Errorf("pass %d at %v read the account: %v, want %v", pass, started.Sub(closed), read, want)
		}
		if pass == 3 {
			if got := txIDs(s.transfers); !slices.Equal(got, []string{refund.ID}) {
				t.Errorf("transfers after pass 3 = %v, want [%s]", got, refund.ID)
			}
		}
	}
}

// A finished grant's account whose read failed is read again on the next pass,
// though it is no tenth pass, until a read of it succeeds; then it is settled.
// The first pass after a start, which reads every account, may be the one that
// failed.
func TestPassReadsAFinishedGrantsAccountAgainAfterAFailure(t *testing.T) {
	const ended = "0.0.1003"
	m := &fakeMirror{
		ledger:  map[string][]mirror.Transaction{ended: {paid("tx-1", 10, ended, 100)}},
		failFor: ended,
		fail:    errors.New("mirror: HTTP 503"),
	}
	s := newStore()
	s.accounts = []store.GrantAccount{finished("grant-1003", ended)}
	p := newPoller(m, s)
	p.now = clockFrom(settledAt)

	for pass := range 10 {
		if pass == 2 {
			m.fail = nil
		}
		before := len(m.reads[ended])
		if _, ok := p.pass(context.Background()); ok != (pass >= 2) {
			t.Errorf("pass %d complete: %v, want %v", pass, ok, pass >= 2)
		}
		if read, want := len(m.reads[ended]) > before, pass <= 2; read != want {
			t.Errorf("pass %d read the account: %v, want %v", pass, read, want)
		}
	}
	if got := txIDs(s.transfers); !slices.Equal(got, []string{"tx-1"}) {
		t.Errorf("transfers = %v, want [tx-1]", got)
	}
}

// A finished grant that the store lists only from some pass on, as one
// accepted from the feed after it ended, has its account read on that pass,
// though it is no tenth pass.
func TestPassReadsAFinishedGrantsAccountWhenItAppears(t *testing.T) {
	const ended = "0.0.1003"
	m := &fakeMirror{ledger: map[string][]mirror.Transaction{ended: {paid("tx-1", 10, ended, 100)}}}
	s := newStore()
	s.accounts = []store.GrantAccount{live(walletGrant, wallet)}
	p := newPoller(m, s)
	p.now = clockFrom(settledAt)

	for pass := range 11 {
		if pass == 3 {
			s.accounts = append(s.accounts, finished("grant-1003", ended))
		}
		before := len(m.reads[ended])
		if _, ok := p.pass(context.Background()); !ok {
			t.Fatalf("pass %d did not complete", pass)
		}
		if read, want := len(m.reads[ended]) > before, pass == 3 || pass == 10; read != want {
			t.Errorf("pass %d read the account: %v, want %v", pass, read, want)
		}
	}
	if got := txIDs(s.transfers); !slices.Equal(got, []string{"tx-1"}) {
		t.Errorf("transfers = %v, want [tx-1]", got)
	}
}

// An account that cannot be read does not stop the others or the receipt log;
// the pass is not complete, and the account is read again from its cursor in
// the next pass.
func TestPassKeepsGoingWhenOneAccountFails(t *testing.T) {
	const other = "0.0.1002"
	m := &fakeMirror{
		ledger: map[string][]mirror.Transaction{
			wallet: {paid("tx-1", 10, wallet, 100)},
			other:  {paid("tx-2", 20, other, 200)},
		},
		failFor: wallet,
		fail:    errors.New("mirror: HTTP 503"),
	}
	s := newStore()
	s.accounts = []store.GrantAccount{live(walletGrant, wallet), finished("grant-1002", other)}
	p := newPoller(m, s)
	log := logTo(p)

	if _, ok := p.pass(context.Background()); ok {
		t.Fatal("pass completed although one account failed")
	}
	if got := txIDs(s.transfers); !slices.Equal(got, []string{"tx-2"}) {
		t.Errorf("transfers = %v, want [tx-2]", got)
	}
	if _, moved := s.cursors[transfersSource]; moved {
		t.Error("the failed account's cursor moved")
	}
	// The receipt log is still read.
	if _, ok := s.checked[topicSource]; !ok {
		t.Error("the receipt log was not read")
	}
	for _, want := range []string{`level=ERROR msg="reading transfers failed"`, "grant=" + walletGrant, "account=" + wallet} {
		if !strings.Contains(log.String(), want) {
			t.Errorf("log does not say %s:\n%s", want, log)
		}
	}

	m.fail = nil
	if _, ok := p.pass(context.Background()); !ok {
		t.Fatal("pass did not complete after the failure cleared")
	}
	if got := txIDs(s.transfers); !slices.Equal(got, []string{"tx-2", "tx-1"}) {
		t.Errorf("transfers = %v, want [tx-2 tx-1]", got)
	}
	if got := m.reads[wallet]; !slices.Equal(got, []int64{4, 4}) {
		t.Errorf("reads after %v, want [4 4]", got)
	}
}

func TestPassStopsAnAccountWhenSavingFails(t *testing.T) {
	m := &fakeMirror{ledger: map[string][]mirror.Transaction{wallet: {
		paid("tx-1", 10, wallet, 100),
		paid("tx-2", 20, wallet, 200),
		paid("tx-3", 30, wallet, 300),
	}}}
	s := newStore()
	s.accounts = []store.GrantAccount{live(walletGrant, wallet)}
	s.fail = errors.New("store: down")
	p := newPoller(m, s)

	if _, ok := p.pass(context.Background()); ok {
		t.Fatal("pass completed although saving failed")
	}
	// The next page is not read past a page that was not stored.
	if got := m.reads[wallet]; !slices.Equal(got, []int64{4}) {
		t.Errorf("reads after %v, want [4]", got)
	}
}

// When the grants' accounts cannot be listed, the pass is not complete, but
// the request feed and the receipt log are read all the same.
func TestPassReadsTheOtherSourcesWhenGrantAccountsCannotBeListed(t *testing.T) {
	const account = "0.0.11728969"
	m := &fakeMirror{
		ledger:   map[string][]mirror.Transaction{wallet: {paid("tx-1", 10, wallet, 100)}},
		topic:    []mirror.Message{{Sequence: 1, Consensus: 101, Payer: payee, Payload: receiptPayload("0.0.7-1-000000001")}},
		feed:     []mirror.Message{{Sequence: 1, Consensus: 101, Payer: lab, Payload: requestPayload("grant-bf5599b2d4d33f01", account)}},
		origins:  map[string]mirror.Origin{account: origin("grant-bf5599b2d4d33f01", account)},
		ingested: 7e9,
	}
	s := newStore()
	s.accounts = []store.GrantAccount{live(walletGrant, wallet)}
	s.listFail = errors.New("store: down")
	p := newPoller(m, s)
	log := logTo(p)

	if _, ok := p.pass(context.Background()); ok {
		t.Fatal("pass completed although the grants' accounts could not be listed")
	}
	if len(m.reads) != 0 {
		t.Errorf("accounts read: %v", m.reads)
	}
	if got := grantSequences(s.grants); !slices.Equal(got, []int64{1}) || s.cursors[feedSource] != 1 {
		t.Errorf("grants = %v, feed cursor %d; want [1], 1", got, s.cursors[feedSource])
	}
	if len(s.receipts) != 1 || s.checked[topicSource] != 7e9 {
		t.Errorf("%d receipts, receipt log checked at %d; want 1 and 7e9", len(s.receipts), s.checked[topicSource])
	}
	if want := `level=ERROR msg="listing the grants' accounts failed"`; !strings.Contains(log.String(), want) {
		t.Errorf("log does not say %s:\n%s", want, log)
	}
}

// Each pass logs how long it took, how many accounts of live and of finished
// grants it read and whether it was complete.
func TestPassLogsWhatItDid(t *testing.T) {
	m := &fakeMirror{}
	s := newStore()
	s.accounts = []store.GrantAccount{
		live(walletGrant, wallet), finished("grant-1002", "0.0.1002"), finished("grant-1003", "0.0.1003"),
	}
	p := newPoller(m, s)
	p.now = clockFrom(settledAt)
	log := logTo(p)

	for range 2 {
		if _, ok := p.pass(context.Background()); !ok {
			t.Fatal("pass did not complete")
		}
	}
	m.failFor, m.fail = wallet, errors.New("mirror: HTTP 503")
	if _, ok := p.pass(context.Background()); ok {
		t.Fatal("pass completed although an account failed")
	}
	s.listFail = errors.New("store: down")
	if _, ok := p.pass(context.Background()); ok {
		t.Fatal("pass completed although the accounts could not be listed")
	}

	// The clock moves a second each time the pass reads it: at its start and
	// at its end.
	var got []string
	for line := range strings.Lines(log.String()) {
		if _, entry, ok := strings.Cut(line, `level=INFO msg="pass done" `); ok {
			got = append(got, strings.TrimSpace(entry))
		}
	}
	want := []string{
		"duration=1s live_accounts=1 finished_accounts=2 complete=true",
		"duration=1s live_accounts=1 finished_accounts=0 complete=true",
		"duration=1s live_accounts=1 finished_accounts=0 complete=false",
		"duration=1s live_accounts=0 finished_accounts=0 complete=false",
	}
	if !slices.Equal(got, want) {
		t.Errorf("passes logged:\n%s\nwant\n%s", strings.Join(got, "\n"), strings.Join(want, "\n"))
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

	if _, ok := p.pass(context.Background()); !ok {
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
	if m.messageReads[topic] != 3 || s.checked[topicSource] != 7e9 {
		t.Errorf("%d reads, checked at %d; want 3 reads, checked at 7e9", m.messageReads[topic], s.checked[topicSource])
	}

	// Nothing new: the read is recorded again, with the newer time.
	m.ingested = 9e9
	if _, ok := p.pass(context.Background()); !ok {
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

			if _, ok := p.pass(context.Background()); ok {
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
	m := &fakeMirror{ledger: map[string][]mirror.Transaction{wallet: {paid("tx-1", 10, wallet, 100)}}}
	s := newStore()
	s.accounts = []store.GrantAccount{live(walletGrant, wallet)}
	p := newPoller(m, s)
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

// The request feed is read page by page: the grants and every notice are
// stored, and the cursor moves past every message, a grant or not.
func TestPassReadsTheRequestFeed(t *testing.T) {
	const (
		first         = "grant-bf5599b2d4d33f01"
		firstAccount  = "0.0.11728969"
		second        = "grant-618cd77275eef0b0"
		secondAccount = "0.0.11728979"
	)
	m := &fakeMirror{
		feed: []mirror.Message{
			{Sequence: 1, Consensus: 101, Payer: lab, Payload: requestPayload(first, firstAccount)},
			{Sequence: 2, Consensus: 102, Payer: lab, Payload: resultPayload(first)},
			{Sequence: 3, Consensus: 103, Payer: lab, Payload: []byte(`{"type":"grant.funding"}`)},
			{Sequence: 4, Consensus: 104, Payer: "0.0.6666", Payload: closedPayload(first)},
			{Sequence: 5, Consensus: 105, Payer: lab, Payload: requestPayload(second, secondAccount)},
		},
		origins: map[string]mirror.Origin{
			firstAccount:  origin(first, firstAccount),
			secondAccount: origin(second, secondAccount),
		},
	}
	s := newStore()
	p := newPoller(m, s)

	if _, ok := p.pass(context.Background()); !ok {
		t.Fatal("pass did not complete")
	}
	terms, err := grant.ParseRequest(m.feed[0].Payload)
	if err != nil {
		t.Fatal(err)
	}
	want := grant.Grant{
		Topic:          feed,
		Sequence:       1,
		Consensus:      101,
		LabAccount:     lab,
		Terms:          terms,
		AccountCreated: 1796390506253854104,
		CreationTxID:   operator + "-1796390501-487525582",
		Message:        m.feed[0].Payload,
	}
	if got := grantSequences(s.grants); !slices.Equal(got, []int64{1, 5}) {
		t.Fatalf("grants = %v, want [1 5]", got)
	}
	if !reflect.DeepEqual(s.grants[0], want) {
		t.Errorf("grant = %+v\nwant %+v", s.grants[0], want)
	}
	if g := s.grants[1]; g.GrantID != second || g.Account != secondAccount {
		t.Errorf("second grant is %s for %s", g.GrantID, g.Account)
	}
	// The stranger's grant.closed is stored: whether it counts is decided
	// when it is read.
	wantNotices := []grant.Notice{
		{Topic: feed, Sequence: 2, Consensus: 102, PostedBy: lab,
			NoticeFields: grant.NoticeFields{Type: grant.Result, GrantID: first}, Message: m.feed[1].Payload},
		{Topic: feed, Sequence: 4, Consensus: 104, PostedBy: "0.0.6666",
			NoticeFields: grant.NoticeFields{Type: grant.Closed, GrantID: first}, Message: m.feed[3].Payload},
	}
	if !reflect.DeepEqual(s.notices, wantNotices) {
		t.Errorf("notices = %+v\nwant %+v", s.notices, wantNotices)
	}
	if s.cursors[feedSource] != 5 || !slices.Equal(s.feedSaves, []int64{2, 4, 5}) {
		t.Errorf("cursor %d, saved at %v; want 5, saved at [2 4 5]", s.cursors[feedSource], s.feedSaves)
	}
	if !slices.Equal(m.originReads, []string{firstAccount, secondAccount}) {
		t.Errorf("accounts read: %v", m.originReads)
	}

	// Nothing new: one read from the cursor, nothing saved, no account read.
	s.saves = 0
	if _, ok := p.pass(context.Background()); !ok {
		t.Fatal("second pass did not complete")
	}
	if m.messageReads[feed] != 4 || s.saves != 0 || len(m.originReads) != 2 {
		t.Errorf("second pass: %d reads in all, %d saves, %d accounts read", m.messageReads[feed], s.saves, len(m.originReads))
	}
}

// A request that names no account the operator opened for it and for its
// payer is logged and skipped, and the cursor moves past it. It does not
// stand in the way of a later valid request for the same grant.
func TestPassSkipsARefusedGrantRequest(t *testing.T) {
	const (
		grantID = "grant-bf5599b2d4d33f01"
		account = "0.0.11728969"
		later   = "0.0.11728979"
	)
	opened := origin(grantID, account)
	byOther := opened
	byOther.CreationTxID, byOther.Creator = "0.0.999-1796390501-487525582", "0.0.999"
	otherMemo := opened
	otherMemo.Memo = grant.AccountMemo("grant-618cd77275eef0b0")
	otherCreation := opened
	otherCreation.CreationMemo = "probono:grant:grant-618cd77275eef0b0 lab:" + lab
	ofAnother := mirror.Origin{Account: "0.0.7005788", Memo: opened.Memo, Created: opened.Created}

	for _, test := range []struct {
		name   string
		payer  string
		origin *mirror.Origin
		reason string
	}{
		{"posted by another account than the lab", "0.0.6666", &opened, grant.NotFromLab},
		{"the account was opened by another", lab, &byOther, grant.NotCreatedByOperator},
		{"the account was opened for another grant", lab, &otherCreation, grant.CreationMemoMismatch},
		{"the account's memo names another grant", lab, &otherMemo, grant.AccountMemoMismatch},
		{"the Mirror Node has long not shown the account", lab, nil, grant.NoAccount},
		// It found another account by the ID, as an alias or EVM address.
		{"the Mirror Node answers about another account", lab, &ofAnother, grant.NotCreatedByOperator},
	} {
		t.Run(test.name, func(t *testing.T) {
			m := &fakeMirror{
				feed: []mirror.Message{
					{Sequence: 1, Consensus: 101, Payer: test.payer, Payload: requestPayload(grantID, account)},
					{Sequence: 2, Consensus: 102, Payer: lab, Payload: requestPayload(grantID, later)},
				},
				origins: map[string]mirror.Origin{later: origin(grantID, later)},
			}
			if test.origin != nil {
				m.origins[account] = *test.origin
			}
			s := newStore()
			p := newPoller(m, s)
			p.now = at(time.Unix(0, 101).Add(lag))
			log := logTo(p)

			if _, ok := p.pass(context.Background()); !ok {
				t.Fatal("pass did not complete")
			}
			if got := grantSequences(s.grants); !slices.Equal(got, []int64{2}) {
				t.Errorf("grants = %v, want [2]", got)
			}
			if s.cursors[feedSource] != 2 {
				t.Errorf("cursor = %d, want 2", s.cursors[feedSource])
			}
			for _, want := range []string{`msg="grant request refused"`, "sequence=1", "grant=" + grantID,
				"account=" + account, "reason=" + test.reason} {
				if !strings.Contains(log.String(), want) {
					t.Errorf("log does not say %s:\n%s", want, log)
				}
			}
		})
	}
}

// A request the Mirror Node gives no answer for stops the read of the feed:
// the messages before it are saved, and the next pass starts at it.
func TestPassStopsTheFeedWhereTheMirrorNodeDoesNotAnswer(t *testing.T) {
	const (
		first         = "grant-bf5599b2d4d33f01"
		firstAccount  = "0.0.11728969"
		second        = "grant-618cd77275eef0b0"
		secondAccount = "0.0.11728979"
	)
	m := &fakeMirror{
		feed: []mirror.Message{
			{Sequence: 1, Consensus: 101, Payer: lab, Payload: requestPayload(first, firstAccount)},
			{Sequence: 2, Consensus: 102, Payer: lab, Payload: resultPayload(first)},
			{Sequence: 3, Consensus: 103, Payer: operator, Payload: closedPayload(first)},
			{Sequence: 4, Consensus: 104, Payer: lab, Payload: requestPayload(second, secondAccount)},
			{Sequence: 5, Consensus: 105, Payer: lab, Payload: resultPayload(second)},
		},
		origins: map[string]mirror.Origin{
			firstAccount:  origin(first, firstAccount),
			secondAccount: origin(second, secondAccount),
		},
		failFor: secondAccount,
		fail:    errors.New("mirror: account 0.0.11728979: HTTP 503"),
	}
	s := newStore()
	p := newPoller(m, s)

	if _, ok := p.pass(context.Background()); ok {
		t.Fatal("pass completed although an account could not be read")
	}
	// The page that holds the request is saved up to the message before it.
	if s.cursors[feedSource] != 3 || !slices.Equal(s.feedSaves, []int64{2, 3}) {
		t.Errorf("cursor %d, saved at %v; want 3, saved at [2 3]", s.cursors[feedSource], s.feedSaves)
	}
	if got := grantSequences(s.grants); !slices.Equal(got, []int64{1}) {
		t.Errorf("grants = %v, want [1]", got)
	}
	if got := noticeSequences(s.notices); !slices.Equal(got, []int64{2, 3}) {
		t.Errorf("notices = %v, want [2 3]", got)
	}

	m.fail = nil
	if _, ok := p.pass(context.Background()); !ok {
		t.Fatal("pass did not complete after the failure cleared")
	}
	if got := grantSequences(s.grants); !slices.Equal(got, []int64{1, 4}) {
		t.Errorf("grants = %v, want [1 4]", got)
	}
	if got := noticeSequences(s.notices); !slices.Equal(got, []int64{2, 3, 5}) {
		t.Errorf("notices = %v, want [2 3 5]", got)
	}
	if s.cursors[feedSource] != 5 {
		t.Errorf("cursor = %d, want 5", s.cursors[feedSource])
	}
	if !slices.Equal(m.originReads, []string{firstAccount, secondAccount, secondAccount}) {
		t.Errorf("accounts read: %v", m.originReads)
	}
}

// One Mirror Node cluster may trail another: an account it does not show,
// or shows with no record at its creation time, is a refusal only once the
// request is the Mirror Node's lag old. Before that the request is left for a
// later pass and the read stops there. Nothing failed: the pass is complete
// up to just before the request, and no error is logged, for anyone can post
// a request naming an account that does not exist.
func TestPassDecidesOnAMissingAccountOnlyOnceTheRequestIsOld(t *testing.T) {
	const (
		consensus = 1796390510000000000
		grantID   = "grant-bf5599b2d4d33f01"
		account   = "0.0.11728969"
	)
	for _, test := range []struct {
		name   string
		answer error
		reason string
	}{
		{"no account", fmt.Errorf("%w: %s", mirror.ErrNoAccount, account), grant.NoAccount},
		{"no creation record", fmt.Errorf("%w: %s", mirror.ErrNoCreationRecord, account), grant.NotCreatedByOperator},
	} {
		t.Run(test.name, func(t *testing.T) {
			m := &fakeMirror{
				feed: []mirror.Message{
					{Sequence: 1, Consensus: consensus - 5, Payer: lab, Payload: resultPayload(grantID)},
					{Sequence: 2, Consensus: consensus, Payer: lab, Payload: requestPayload(grantID, account)},
				},
				failFor: account,
				fail:    test.answer,
			}
			s := newStore()
			p := newPoller(m, s)
			log := logTo(p)

			p.now = at(time.Unix(0, consensus).Add(lag - time.Nanosecond))
			upTo, ok := p.pass(context.Background())
			if !ok {
				t.Fatal("pass did not complete")
			}
			if want := time.Unix(0, consensus-1); !upTo.Equal(want) {
				t.Errorf("complete up to %v, want %v: just before the request", upTo, want)
			}
			if s.cursors[feedSource] != 1 || len(s.grants) != 0 || len(s.notices) != 1 {
				t.Errorf("cursor %d with %d grants and %d notices; want 1 with none and 1", s.cursors[feedSource], len(s.grants), len(s.notices))
			}
			for _, want := range []string{`level=INFO msg="grant request left for a later pass"`, "sequence=2", "account=" + account} {
				if !strings.Contains(log.String(), want) {
					t.Errorf("log does not say %s:\n%s", want, log)
				}
			}
			if strings.Contains(log.String(), "level=ERROR") {
				t.Errorf("the wait was logged as an error:\n%s", log)
			}

			old := time.Unix(0, consensus).Add(lag)
			p.now = at(old)
			if upTo, ok := p.pass(context.Background()); !ok || !upTo.Equal(old) {
				t.Fatalf("pass = %v, %v; want %v, true", upTo, ok, old)
			}
			if s.cursors[feedSource] != 2 || len(s.grants) != 0 {
				t.Errorf("cursor %d with %d grants; want 2 with none", s.cursors[feedSource], len(s.grants))
			}
			if !strings.Contains(log.String(), "reason="+test.reason) {
				t.Errorf("the refusal was not logged:\n%s", log)
			}
		})
	}
}

// The account and the record that created it are two requests to the Mirror
// Node, which two clusters may answer. A young request whose account is shown
// without that record waits, and is a grant once the record is shown.
func TestPassWaitsForTheRecordThatCreatedAnAccount(t *testing.T) {
	const (
		consensus = 1796390510000000000
		grantID   = "grant-bf5599b2d4d33f01"
		account   = "0.0.11728969"
	)
	m := &fakeMirror{
		feed:    []mirror.Message{{Sequence: 1, Consensus: consensus, Payer: lab, Payload: requestPayload(grantID, account)}},
		origins: map[string]mirror.Origin{account: origin(grantID, account)},
		failFor: account,
		fail:    fmt.Errorf("%w: %s", mirror.ErrNoCreationRecord, account),
	}
	s := newStore()
	p := newPoller(m, s)
	p.now = at(time.Unix(0, consensus).Add(5 * time.Second))

	if _, ok := p.pass(context.Background()); !ok {
		t.Fatal("pass did not complete")
	}
	if _, moved := s.cursors[feedSource]; moved || len(s.grants) != 0 {
		t.Fatalf("cursor %d with %d grants; want none moved, none stored", s.cursors[feedSource], len(s.grants))
	}

	m.fail = nil
	if _, ok := p.pass(context.Background()); !ok {
		t.Fatal("second pass did not complete")
	}
	if got := grantSequences(s.grants); !slices.Equal(got, []int64{1}) || s.cursors[feedSource] != 1 {
		t.Errorf("grants = %v, cursor %d; want [1], 1", got, s.cursors[feedSource])
	}
}

// A refused request takes neither its grant ID nor its account: a later
// request from the lab naming the same account is the grant. What the Mirror
// Node showed about the account is asked for once in a read.
func TestPassTakesAnAccountARefusedRequestNamed(t *testing.T) {
	const (
		grantID = "grant-bf5599b2d4d33f01"
		other   = "grant-0123456789abcdef"
		account = "0.0.11728969"
	)
	m := &fakeMirror{
		feed: []mirror.Message{
			// The account was not opened for this grant ID.
			{Sequence: 1, Consensus: 101, Payer: lab, Payload: requestPayload(other, account)},
			// A stranger, first with the lab's own request.
			{Sequence: 2, Consensus: 102, Payer: "0.0.6666", Payload: requestPayload(grantID, account)},
			{Sequence: 3, Consensus: 103, Payer: lab, Payload: requestPayload(grantID, account)},
		},
		origins: map[string]mirror.Origin{account: origin(grantID, account)},
	}
	s := newStore()
	p := newPoller(m, s)
	log := logTo(p)

	if _, ok := p.pass(context.Background()); !ok {
		t.Fatal("pass did not complete")
	}
	if got := grantSequences(s.grants); !slices.Equal(got, []int64{3}) {
		t.Errorf("grants = %v, want [3]", got)
	}
	for _, want := range []string{"sequence=1 grant=" + other + " account=" + account + " reason=" + grant.CreationMemoMismatch,
		"sequence=2 grant=" + grantID + " account=" + account + " reason=" + grant.NotFromLab} {
		if !strings.Contains(log.String(), want) {
			t.Errorf("log does not say %s:\n%s", want, log)
		}
	}
	if !slices.Equal(m.originReads, []string{account}) {
		t.Errorf("accounts read: %v, want [%s]", m.originReads, account)
	}
}

// The request feed is read first, and a pass asks the Mirror Node about at
// most Lookups accounts. Past them the read stops at the next request that
// needs one, and the next pass goes on from there: however many requests
// anyone posts, a pass ends, and the other sources are read in each after
// the feed, the grants' accounts before the receipt log.
func TestPassAsksAboutSoManyAccounts(t *testing.T) {
	const (
		first, firstAccount   = "grant-bf5599b2d4d33f01", "0.0.11728969"
		second, secondAccount = "grant-618cd77275eef0b0", "0.0.11728979"
		third, thirdAccount   = "grant-0123456789abcdef", "0.0.11728981"
	)
	m := &fakeMirror{
		ledger: map[string][]mirror.Transaction{wallet: {paid("tx-1", 10, wallet, 100)}},
		topic:  []mirror.Message{{Sequence: 1, Consensus: 101, Payer: payee, Payload: receiptPayload("0.0.7-1-000000001")}},
		feed: []mirror.Message{
			{Sequence: 1, Consensus: 101, Payer: lab, Payload: requestPayload(first, firstAccount)},
			{Sequence: 2, Consensus: 102, Payer: lab, Payload: resultPayload(first)},
			{Sequence: 3, Consensus: 103, Payer: lab, Payload: requestPayload(second, secondAccount)},
			{Sequence: 4, Consensus: 104, Payer: lab, Payload: requestPayload(third, thirdAccount)},
		},
		origins: map[string]mirror.Origin{
			firstAccount:  origin(first, firstAccount),
			secondAccount: origin(second, secondAccount),
			thirdAccount:  origin(third, thirdAccount),
		},
		ingested: 7e9,
	}
	s := newStore()
	s.accounts = []store.GrantAccount{live(walletGrant, wallet)}
	p := newPoller(m, s)
	p.cfg.Lookups = 2
	now := time.Unix(0, 1000)
	p.now = at(now)

	upTo, ok := p.pass(context.Background())
	if !ok {
		t.Fatal("pass did not complete")
	}
	if want := time.Unix(0, 103); !upTo.Equal(want) {
		t.Errorf("complete up to %v, want %v: just before the request left", upTo, want)
	}
	if got := grantSequences(s.grants); !slices.Equal(got, []int64{1, 3}) || s.cursors[feedSource] != 3 {
		t.Errorf("grants = %v, cursor %d; want [1 3], 3", got, s.cursors[feedSource])
	}
	if !slices.Equal(m.originReads, []string{firstAccount, secondAccount}) {
		t.Errorf("accounts read: %v", m.originReads)
	}
	transfersRead, topicRead := slices.Index(m.calls, "transfers"), slices.Index(m.calls, topic)
	if m.calls[0] != feed || transfersRead < 0 || topicRead < transfersRead ||
		slices.Contains(m.calls[transfersRead:], feed) || slices.Contains(m.calls[topicRead:], "transfers") {
		t.Errorf("reads: %v; want the feed, then the transfers, then the receipt log", m.calls)
	}
	// The grants the pass found had their accounts read in it.
	for _, account := range []string{wallet, firstAccount, secondAccount} {
		if len(m.reads[account]) != 1 {
			t.Errorf("account %s was read %d times", account, len(m.reads[account]))
		}
	}

	if upTo, ok := p.pass(context.Background()); !ok || !upTo.Equal(now) {
		t.Fatalf("second pass = %v, %v; want %v, true", upTo, ok, now)
	}
	if got := grantSequences(s.grants); !slices.Equal(got, []int64{1, 3, 4}) || s.cursors[feedSource] != 4 {
		t.Errorf("grants = %v, cursor %d; want [1 3 4], 4", got, s.cursors[feedSource])
	}
}

// Only the first accepted request for a grant ID or an account is a grant. A
// later one is skipped without asking the Mirror Node, whether the first is
// on its page, on an earlier page or from an earlier pass.
func TestPassChecksOneRequestPerGrantAndAccount(t *testing.T) {
	const (
		first   = "grant-bf5599b2d4d33f01"
		second  = "grant-618cd77275eef0b0"
		third   = "grant-0123456789abcdef"
		account = "0.0.11728969"
		other   = "0.0.11728979"
		third1  = "0.0.11728981"
		third2  = "0.0.11728983"
	)
	m := &fakeMirror{
		feed: []mirror.Message{
			{Sequence: 1, Consensus: 101, Payer: lab, Payload: requestPayload(first, account)},
			// The same grant ID, on the same page.
			{Sequence: 2, Consensus: 102, Payer: lab, Payload: requestPayload(first, other)},
			// The same account, on the next page.
			{Sequence: 3, Consensus: 103, Payer: lab, Payload: requestPayload(second, account)},
			{Sequence: 4, Consensus: 104, Payer: lab, Payload: requestPayload(third, third1)},
		},
		// Each would pass if it were read.
		origins: map[string]mirror.Origin{
			account: origin(first, account),
			other:   origin(first, other),
			third1:  origin(third, third1),
			third2:  origin(third, third2),
		},
	}
	s := newStore()
	p := newPoller(m, s)
	log := logTo(p)

	if _, ok := p.pass(context.Background()); !ok {
		t.Fatal("pass did not complete")
	}
	// The same grant ID again, in the next pass.
	m.feed = append(m.feed, mirror.Message{Sequence: 5, Consensus: 105, Payer: lab, Payload: requestPayload(third, third2)})
	if _, ok := p.pass(context.Background()); !ok {
		t.Fatal("second pass did not complete")
	}

	if got := grantSequences(s.grants); !slices.Equal(got, []int64{1, 4}) {
		t.Errorf("grants = %v, want [1 4]", got)
	}
	if !slices.Equal(m.originReads, []string{account, third1}) {
		t.Errorf("accounts read: %v, want [%s %s]", m.originReads, account, third1)
	}
	if s.cursors[feedSource] != 5 {
		t.Errorf("cursor = %d, want 5", s.cursors[feedSource])
	}
	if n := strings.Count(log.String(), `msg="later grant request ignored"`); n != 3 {
		t.Errorf("%d later requests logged, want 3:\n%s", n, log)
	}
}

// The request feed is read apart from the other sources: when it fails, the
// grants' accounts and the receipt log are still read, but the pass is not
// complete.
func TestPassReadsTheOtherSourcesWhenTheFeedFails(t *testing.T) {
	const account = "0.0.11728969"
	for _, test := range []struct {
		name    string
		failFor string
	}{
		{"the feed cannot be read", feed},
		{"a grant's account cannot be read", account},
	} {
		t.Run(test.name, func(t *testing.T) {
			m := &fakeMirror{
				ledger:   map[string][]mirror.Transaction{wallet: {paid("tx-1", 10, wallet, 100)}},
				topic:    []mirror.Message{{Sequence: 1, Consensus: 101, Payer: payee, Payload: receiptPayload("0.0.7-1-000000001")}},
				feed:     []mirror.Message{{Sequence: 1, Consensus: 101, Payer: lab, Payload: requestPayload("grant-bf5599b2d4d33f01", account)}},
				failFor:  test.failFor,
				fail:     errors.New("mirror: HTTP 503"),
				ingested: 7e9,
			}
			s := newStore()
			s.accounts = []store.GrantAccount{live(walletGrant, wallet)}
			p := newPoller(m, s)

			if _, ok := p.pass(context.Background()); ok {
				t.Fatal("pass completed although the feed failed")
			}
			if _, moved := s.cursors[feedSource]; moved {
				t.Error("the feed's cursor moved")
			}
			if got := txIDs(s.transfers); !slices.Equal(got, []string{"tx-1"}) {
				t.Errorf("transfers = %v, want [tx-1]", got)
			}
			if len(s.receipts) != 1 || s.checked[topicSource] != 7e9 {
				t.Errorf("%d receipts, receipt log checked at %d; want 1 and 7e9", len(s.receipts), s.checked[topicSource])
			}
		})
	}
}

// While the feed waits at a young request, what is stored is complete up to
// just before it, and IndexedAt says so.
func TestRunSetsIndexedAtJustBeforeAYoungRequest(t *testing.T) {
	const consensus = 1796390510000000000
	m := &fakeMirror{feed: []mirror.Message{
		{Sequence: 1, Consensus: consensus, Payer: lab, Payload: requestPayload("grant-bf5599b2d4d33f01", "0.0.11728969")},
	}}
	p := newPoller(m, newStore())
	p.now = at(time.Unix(0, consensus).Add(10 * time.Second))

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

	if at, want := p.IndexedAt(), time.Unix(0, consensus-1); !at.Equal(want) {
		t.Errorf("IndexedAt = %v, want %v", at, want)
	}
}

// IndexedAt never goes back. A request the Mirror Node shows only after a
// pass found the feed complete may stop a later pass at a time before that
// one; what the earlier pass found still holds.
func TestRunNeverMovesIndexedAtBack(t *testing.T) {
	const consensus = 1796390510000000000
	now := time.Unix(0, consensus).Add(10 * time.Second)
	m := &fakeMirror{
		feed:     []mirror.Message{{Sequence: 1, Consensus: consensus, Payer: lab, Payload: requestPayload("grant-bf5599b2d4d33f01", "0.0.11728969")}},
		feedFrom: 2,
	}
	s := newStore()
	s.passes = make(chan struct{}, 1)
	p := newPoller(m, s)
	p.cfg.Interval = time.Millisecond
	p.now = at(now)

	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() {
		defer close(done)
		p.Run(ctx)
	}()
	// Every pass reads the receipt log, and a pass starts only after the one
	// before it was judged: once a third pass reads it, the second, which
	// found the request, has been judged.
	for range 3 {
		select {
		case <-s.passes:
		case <-time.After(5 * time.Second):
			t.Fatal("no pass reached the receipt log")
		}
	}
	cancel()
	<-done

	if at := p.IndexedAt(); !at.Equal(now) {
		t.Errorf("IndexedAt = %v, want %v", at, now)
	}
	if m.messageReads[feed] < 2 {
		t.Errorf("the feed was read %d times", m.messageReads[feed])
	}
}

// A pass that could not read the request feed does not count as complete:
// what is stored is not complete up to its start.
func TestRunLeavesIndexedAtUnsetWhileTheFeedFails(t *testing.T) {
	m := &fakeMirror{failFor: feed, fail: errors.New("mirror: HTTP 503"), ingested: 7e9}
	s := newStore()
	s.passes = make(chan struct{}, 1)
	p := newPoller(m, s)
	p.cfg.Interval = time.Millisecond
	p.now = time.Now

	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() {
		defer close(done)
		p.Run(ctx)
	}()
	// A second pass starts only after the first one was judged.
	for range 2 {
		select {
		case <-s.passes:
		case <-time.After(5 * time.Second):
			t.Fatal("no pass reached the receipt log")
		}
	}
	cancel()
	<-done

	if at := p.IndexedAt(); !at.IsZero() {
		t.Errorf("IndexedAt = %v", at)
	}
}
