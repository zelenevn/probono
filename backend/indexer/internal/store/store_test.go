package store

import (
	"context"
	"encoding/json"
	"fmt"
	"io/fs"
	"math"
	"net/url"
	"os"
	"reflect"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/pressly/goose/v3/lock"

	"github.com/zelenevn/probono/backend/indexer/internal/grant"
	"github.com/zelenevn/probono/backend/indexer/internal/mirror"
	"github.com/zelenevn/probono/backend/indexer/internal/payment"
	"github.com/zelenevn/probono/backend/indexer/internal/receipt"
	"github.com/zelenevn/probono/backend/indexer/internal/transfer"
)

const (
	usdc        = "0.0.429274"
	provider    = "0.0.2002"
	stranger    = "0.0.6666"
	donor       = "0.0.11700650"
	facilitator = "0.0.7162784"
	topic       = "0.0.11726414"

	// grantID is the grant the test payments are made by, out of its
	// account.
	grantID      = "grant-bf5599b2d4d33f01"
	grantAccount = "0.0.11728969"
	source       = "transfers:" + grantAccount + ":" + usdc

	// oldPayer is the one account payments were read from before 00004.
	oldPayer = "0.0.11669075"

	// t0 is a consensus time; the tests count from it.
	t0     = int64(1796402576_000000000)
	window = 5 * time.Minute
	lag    = 30 * time.Second
)

var view = View{Asset: usdc, Topic: topic, Window: window, Lag: lag, Feed: feed, Operator: operator, Facilitator: facilitator}

// database returns the URL of an empty schema in the database named by
// INDEXER_TEST_DATABASE_URL, and skips the test when it is not set:
//
//	docker-compose up -d postgres
//	INDEXER_TEST_DATABASE_URL=postgres://indexer:indexer@127.0.0.1:5432/indexer go test ./...
//
// Each test gets its own schema, so tests do not see each other's rows and
// leave nothing behind.
func database(t *testing.T) (string, context.Context) {
	t.Helper()
	databaseURL := os.Getenv("INDEXER_TEST_DATABASE_URL")
	if databaseURL == "" {
		t.Skip("INDEXER_TEST_DATABASE_URL is not set")
	}
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	t.Cleanup(cancel)

	schemaName := fmt.Sprintf("indexer_test_%d", time.Now().UnixNano())
	admin, err := pgx.Connect(ctx, databaseURL)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := admin.Exec(ctx, "CREATE SCHEMA "+schemaName); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		cleanup, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		admin.Exec(cleanup, "DROP SCHEMA "+schemaName+" CASCADE")
		admin.Close(cleanup)
	})

	u, err := url.Parse(databaseURL)
	if err != nil {
		t.Fatal(err)
	}
	query := u.Query()
	query.Set("search_path", schemaName)
	u.RawQuery = query.Encode()
	return u.String(), ctx
}

func open(t *testing.T) (*Store, context.Context) {
	t.Helper()
	databaseURL, ctx := database(t)
	s, err := Open(ctx, databaseURL)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(s.Close)
	return s, ctx
}

// openGranted opens a store that holds the grant the test payments are made
// by.
func openGranted(t *testing.T) (*Store, context.Context) {
	t.Helper()
	s, ctx := open(t)
	saveFeed(t, s, 1, []grant.Grant{accepted(t, 1, grantID, grantAccount, spendBy)})
	return s, ctx
}

// pay is a payment of amount out of the grant's account to the provider, as
// the poller reads it: a CRYPTOTRANSFER the facilitator submitted, and
// nothing else moved in the asset. txID is the facilitator's.
func pay(txID string, consensus, amount int64) transfer.Transfer {
	return transfer.Transfer{
		Account: grantAccount, TxID: txID, Consensus: consensus, Type: "CRYPTOTRANSFER", FeePayer: facilitator, Asset: usdc,
		Amount: -amount, Others: []transfer.Movement{{Account: provider, Amount: amount}},
	}
}

// paid is the payment a transfer made by pay is listed as.
func paid(tr transfer.Transfer) payment.Payment {
	return payment.Payment{TxID: tr.TxID, Consensus: tr.Consensus, Payer: tr.Account, Payee: provider, Asset: tr.Asset, Amount: -tr.Amount}
}

// facilitated is the ID of a transaction whose fee the facilitator paid.
func facilitated(seconds int64) string {
	return fmt.Sprintf("%s-%d-000000001", facilitator, seconds)
}

// rcpt is a receipt on the test topic.
func rcpt(seq int64, consensus int64, postedBy, txID, amount string) receipt.Receipt {
	return receipt.Receipt{
		Topic: topic, Sequence: seq, Consensus: consensus, PostedBy: postedBy, TxID: txID, Amount: amount,
		Message: fmt.Appendf(nil, `{"amount":%q,"txId":%q}`, amount, txID),
	}
}

// save stores transfers of one account in one asset, read up to the last
// one.
func save(t *testing.T, ctx context.Context, s *Store, transfers ...transfer.Transfer) {
	t.Helper()
	last := transfers[len(transfers)-1]
	if err := s.SaveTransfers(ctx, TransfersSource(last.Account, last.Asset), last.Consensus, transfers); err != nil {
		t.Fatal(err)
	}
}

func saveReceipts(t *testing.T, ctx context.Context, s *Store, receipts ...receipt.Receipt) {
	t.Helper()
	if err := s.SaveReceipts(ctx, TopicSource(topic), receipts[len(receipts)-1].Sequence, receipts); err != nil {
		t.Fatal(err)
	}
}

// states returns each listed payment's state and matching receipt, by
// transaction ID.
func states(t *testing.T, ctx context.Context, s *Store, v View) map[string]string {
	t.Helper()
	rows, err := s.Payments(ctx, v, Page{Limit: 1000}, "")
	if err != nil {
		t.Fatal(err)
	}
	out := map[string]string{}
	for _, p := range rows {
		state := p.Status
		if p.Receipt != nil {
			state += fmt.Sprintf(" #%d", p.Receipt.Sequence)
		}
		out[p.TxID] = state
	}
	return out
}

// reasons returns each receipt's reason, "valid" for none, by sequence number.
func reasons(t *testing.T, ctx context.Context, s *Store, v View) map[int64]string {
	t.Helper()
	rows, err := s.Receipts(ctx, v, Page{Limit: 1000})
	if err != nil {
		t.Fatal(err)
	}
	out := map[int64]string{}
	for _, r := range rows {
		reason := r.Reason
		if reason == "" {
			reason = "valid"
		}
		out[r.Sequence] = reason
	}
	return out
}

func equalMaps[K comparable](t *testing.T, what string, got, want map[K]string) {
	t.Helper()
	for k, w := range want {
		if got[k] != w {
			t.Errorf("%s %v = %q, want %q", what, k, got[k], w)
		}
	}
	for k, g := range got {
		if _, ok := want[k]; !ok {
			t.Errorf("%s %v = %q, not expected", what, k, g)
		}
	}
}

func TestSaveAndListPayments(t *testing.T) {
	s, ctx := openGranted(t)

	if got, err := s.Cursor(ctx, source); err != nil || got != 0 {
		t.Fatalf("cursor of a new source = %d, %v", got, err)
	}

	first := []transfer.Transfer{pay(facilitated(100), 110, 1000), pay(facilitated(200), 210, 2000)}
	if err := s.SaveTransfers(ctx, source, 210, first); err != nil {
		t.Fatal(err)
	}
	hbar := pay(facilitated(300), 310, 5)
	hbar.Asset = "0.0.0"
	save(t, ctx, s, hbar)
	largest := pay(facilitated(320), 320, math.MaxInt64)
	if err := s.SaveTransfers(ctx, source, 320, []transfer.Transfer{largest}); err != nil {
		t.Fatal(err)
	}

	if got, err := s.Cursor(ctx, source); err != nil || got != 320 {
		t.Errorf("cursor = %d, %v; want 320", got, err)
	}
	rows, err := s.Payments(ctx, view, Page{Limit: 10}, "")
	if err != nil {
		t.Fatal(err)
	}
	// Newest first, the HBAR payment left out; nothing read from the
	// receipt log yet, so every payment is settled.
	want := []PaymentRow{
		{GrantID: grantID, Payment: paid(largest), Status: Settled},
		{GrantID: grantID, Payment: paid(first[1]), Status: Settled},
		{GrantID: grantID, Payment: paid(first[0]), Status: Settled},
	}
	if !slices.EqualFunc(rows, want, func(a, b PaymentRow) bool {
		return a.GrantID == b.GrantID && a.Payment == b.Payment && a.Status == b.Status && a.Receipt == nil
	}) {
		t.Errorf("payments = %+v\nwant %+v", rows, want)
	}
	if rows, err := s.Payments(ctx, view, Page{Limit: 2}, ""); err != nil || len(rows) != 2 || rows[0].Consensus != 320 {
		t.Errorf("payments with limit 2 = %+v, %v", rows, err)
	}
}

// A transfer is read back as it was stored: its type and nonce, the memo as
// written, the other accounts' movements in their order, none when nothing
// else moved, and the largest amounts exactly.
func TestTransferIsStoredAsRead(t *testing.T) {
	s, ctx := open(t)
	stored := []transfer.Transfer{
		{
			Account: grantAccount, TxID: facilitated(100), Consensus: t0, Type: "CRYPTOTRANSFER", FeePayer: facilitator, Asset: usdc,
			Amount: -10000, Memo: "x402 · café 研究",
			Others: []transfer.Movement{{Account: "0.0.10", Amount: 2500}, {Account: provider, Amount: 7500}},
		},
		{
			Account: grantAccount, TxID: operator + "-1796402577-000000001", Consensus: t0 + 1, Type: "TOKENAIRDROP", FeePayer: operator,
			Asset: usdc, Amount: math.MaxInt64, Others: []transfer.Movement{},
		},
		{
			Account: grantAccount, TxID: facilitated(102), Consensus: t0 + 2, Type: "CRYPTOTRANSFER", Nonce: math.MaxInt32,
			FeePayer: facilitator, Asset: usdc,
			Amount: math.MinInt64 + 1, Others: []transfer.Movement{{Account: provider, Amount: math.MaxInt64}},
		},
	}
	save(t, ctx, s, stored...)

	if got := storedTransfers(t, ctx, s); !reflect.DeepEqual(got, stored) {
		t.Errorf("transfers = %+v\nwant %+v", got, stored)
	}
}

// storedTransfers reads back every stored transfer, in the order stored.
func storedTransfers(t *testing.T, ctx context.Context, s *Store) []transfer.Transfer {
	t.Helper()
	rows, err := s.pool.Query(ctx,
		`SELECT account, tx_id, consensus_ns, type, nonce, fee_payer, asset, amount, memo, others::text FROM transfers ORDER BY id`)
	if err != nil {
		t.Fatal(err)
	}
	got, err := pgx.CollectRows(rows, func(row pgx.CollectableRow) (transfer.Transfer, error) {
		var tr transfer.Transfer
		var others string
		if err := row.Scan(&tr.Account, &tr.TxID, &tr.Consensus, &tr.Type, &tr.Nonce, &tr.FeePayer, &tr.Asset, &tr.Amount, &tr.Memo, &others); err != nil {
			return tr, err
		}
		return tr, json.Unmarshal([]byte(others), &tr.Others)
	})
	if err != nil {
		t.Fatal(err)
	}
	return got
}

// Reading a page again, as after a crash between the Mirror Node's answer and
// the commit, changes nothing.
func TestSaveTransfersIsIdempotent(t *testing.T) {
	s, ctx := openGranted(t)
	refund := transfer.Transfer{
		Account: grantAccount, TxID: operator + "-1796402577-000000001", Consensus: 120, Type: "CRYPTOTRANSFER", FeePayer: operator,
		Asset: usdc, Amount: -500, Others: []transfer.Movement{{Account: donor, Amount: 500}},
	}
	page := []transfer.Transfer{pay(facilitated(100), 110, 1000), refund}

	for range 2 {
		if err := s.SaveTransfers(ctx, source, 120, page); err != nil {
			t.Fatal(err)
		}
	}
	// The same page saved under another source: a transfer is one per
	// account, asset and consensus time, whoever read it.
	if err := s.SaveTransfers(ctx, TransfersSource(provider, usdc), 120, page); err != nil {
		t.Fatal(err)
	}
	if n := count(t, s, "transfers"); n != 2 {
		t.Errorf("%d transfers stored, want 2", n)
	}
	// The provider's side of the payment is a transfer of its own.
	theirs := transfer.Transfer{
		Account: provider, TxID: page[0].TxID, Consensus: 110, Type: "CRYPTOTRANSFER", FeePayer: facilitator, Asset: usdc,
		Amount: 1000, Others: []transfer.Movement{{Account: grantAccount, Amount: -1000}},
	}
	save(t, ctx, s, theirs)
	if n := count(t, s, "transfers"); n != 3 {
		t.Errorf("%d transfers stored, want 3", n)
	}

	rows, err := s.Payments(ctx, view, Page{Limit: 10}, "")
	if err != nil {
		t.Fatal(err)
	}
	if len(rows) != 1 || rows[0].Payment != paid(page[0]) {
		t.Errorf("payments = %+v, want %+v", rows, paid(page[0]))
	}
}

func TestCursorOnlyMovesForward(t *testing.T) {
	s, ctx := open(t)

	for _, position := range []int64{200, 100} {
		if err := s.SaveTransfers(ctx, source, position, nil); err != nil {
			t.Fatal(err)
		}
	}
	if got, err := s.Cursor(ctx, source); err != nil || got != 200 {
		t.Errorf("cursor = %d, %v; want 200", got, err)
	}
}

// A page is stored with its cursor or not at all.
func TestSaveTransfersIsAtomic(t *testing.T) {
	s, ctx := openGranted(t)

	// The second transfer breaks the amount check after the first went in.
	page := []transfer.Transfer{pay(facilitated(100), 110, 1000), pay(facilitated(200), 210, 0)}
	if err := s.SaveTransfers(ctx, source, 210, page); err == nil {
		t.Fatal("SaveTransfers stored a transfer of zero")
	}

	if got, err := s.Cursor(ctx, source); err != nil || got != 0 {
		t.Errorf("cursor = %d, %v; want 0", got, err)
	}
	if n := count(t, s, "transfers"); n != 0 {
		t.Errorf("%d transfers stored", n)
	}
	if rows, err := s.Payments(ctx, view, Page{Limit: 10}, ""); err != nil || len(rows) != 0 {
		t.Errorf("payments = %+v, %v; want none", rows, err)
	}
}

// ledger is a CRYPTOTRANSFER as the Mirror Node lists it: feePayer paid its
// fee in HBAR, and it moved USDC as given.
func ledger(feePayer string, seconds int64, moves ...mirror.TokenTransfer) mirror.Transaction {
	return mirror.Transaction{
		ID: fmt.Sprintf("%s-%d-000000001", feePayer, 1796402576+seconds), Consensus: t0 + seconds*1e9, Type: "CRYPTOTRANSFER",
		Transfers: []mirror.Transfer{
			{Account: feePayer, Amount: -120000}, {Account: "0.0.3", Amount: 5000}, {Account: "0.0.98", Amount: 115000},
		},
		TokenTransfers: moves,
	}
}

func moved(account string, amount int64) mirror.TokenTransfer {
	return mirror.TokenTransfer{TokenID: usdc, Account: account, Amount: amount}
}

// child makes tx the nonce-th child record of a transaction: a transfer a
// contract made, through the token's ERC-20 facade or a system contract. It
// keeps its parent's transaction ID, and the fee is on its parent's record.
func child(tx mirror.Transaction, nonce int64) mirror.Transaction {
	tx.Nonce, tx.Transfers = nonce, nil
	return tx
}

// typed gives tx another type.
func typed(tx mirror.Transaction, name string) mirror.Transaction {
	tx.Type = name
	return tx
}

// Every movement of the grant's account is stored; a payment is only a debit
// whose fee the facilitator paid and that went whole to one payee. The
// operator's refund to a donor is not one. A receipt that names a transfer
// that is no payment names no payment.
func TestWhichTransfersArePayments(t *testing.T) {
	s, ctx := openGranted(t)
	cases := []struct {
		what    string
		tx      mirror.Transaction
		payment bool
	}{
		{"a payment", ledger(facilitator, 1, moved(grantAccount, -10000), moved(provider, 10000)), true},
		{"the operator's refund to a donor", ledger(operator, 2, moved(grantAccount, -10000), moved(donor, 10000)), false},
		{"a donor's contribution", ledger(donor, 3, moved(donor, -10000), moved(grantAccount, 10000)), false},
		{"a credit whose fee the facilitator paid", ledger(facilitator, 4, moved(provider, -10000), moved(grantAccount, 10000)), false},
		{"a debit split between two accounts", ledger(facilitator, 5,
			moved(grantAccount, -10000), moved(provider, 9000), moved(stranger, 1000)), false},
		// The payee comes first among the others, by account ID as text.
		{"a payment with another movement beside it", ledger(facilitator, 6,
			moved(grantAccount, -10000), moved(provider, 10000), moved(stranger, -1), moved("0.0.7777", 1)), false},
		{"a debit whose fee the payee paid", ledger(provider, 7, moved(grantAccount, -10000), moved(provider, 10000)), false},
		// The ledger balances every transfer; the rule does not count on it.
		{"a debit the payee got less of", ledger(facilitator, 9, moved(grantAccount, -10000), moved(provider, 9999)), false},
		{"a payment listed in parts", ledger(facilitator, 8,
			moved(provider, 6000), moved(grantAccount, -6000), moved(grantAccount, -4000), moved(provider, 4000)), true},
		// An x402 payment is a top-level CRYPTOTRANSFER. A transfer a
		// contract made in a transaction the facilitator submitted, or one
		// of another type, has the same shape and is none.
		{"a facilitator's child record", child(ledger(facilitator, 10, moved(grantAccount, -10000), moved(provider, 10000)), 1), false},
		{"a facilitator's airdrop", typed(ledger(facilitator, 11, moved(grantAccount, -10000), moved(provider, 10000)), "TOKENAIRDROP"), false},
		// A contribution through the token's ERC-20 facade.
		{"a donor's child record", child(ledger(donor, 12, moved(donor, -10000), moved(grantAccount, 10000)), 1), false},
	}

	var transfers []transfer.Transfer
	var receipts []receipt.Receipt
	wantStates := map[string]string{}
	wantReasons := map[int64]string{}
	for i, c := range cases {
		tr, ok := transfer.From(c.tx, grantAccount, usdc)
		if !ok {
			t.Fatalf("%s: no transfer of the grant's account", c.what)
		}
		transfers = append(transfers, tr)
		seq := int64(i + 1)
		receipts = append(receipts, rcpt(seq, c.tx.Consensus+1, provider, c.tx.ID, "10000"))
		wantReasons[seq] = NoTransfer
		if c.payment {
			wantStates[c.tx.ID] = fmt.Sprintf("%s pays %s 10000 to %s, matched #%d", grantID, grantAccount, provider, seq)
			wantReasons[seq] = "valid"
		}
	}
	save(t, ctx, s, transfers...)
	saveReceipts(t, ctx, s, receipts...)

	if got := storedTransfers(t, ctx, s); !reflect.DeepEqual(got, transfers) {
		t.Errorf("transfers = %+v\nwant %+v", got, transfers)
	}
	rows, err := s.Payments(ctx, view, Page{Limit: 100}, "")
	if err != nil {
		t.Fatal(err)
	}
	got := map[string]string{}
	for _, p := range rows {
		got[p.TxID] = fmt.Sprintf("%s pays %s %d to %s, %s", p.GrantID, p.Payer, p.Amount, p.Payee, p.Status)
		if p.Receipt != nil {
			got[p.TxID] += fmt.Sprintf(" #%d", p.Receipt.Sequence)
		}
	}
	equalMaps(t, "payment", got, wantStates)
	equalMaps(t, "receipt", reasons(t, ctx, s, view), wantReasons)
}

// A transaction's records share its ID and differ in consensus time: each is
// a transfer of its own, stored once however often it is read. Only the
// transaction itself can be a payment, so a receipt that names the ID names
// one payment.
func TestRecordsOfOneTransaction(t *testing.T) {
	s, ctx := openGranted(t)
	parent := ledger(facilitator, 1, moved(grantAccount, -10000), moved(provider, 10000))
	// A contract the payment set off moves more of the grant's USDC, to
	// the provider and to someone else, under the payment's ID.
	first := child(ledger(facilitator, 1, moved(grantAccount, -500), moved(provider, 500)), 1)
	second := child(ledger(facilitator, 1, moved(grantAccount, -700), moved(stranger, 700)), 2)
	first.Consensus, second.Consensus = parent.Consensus+1, parent.Consensus+2
	var page []transfer.Transfer
	for _, tx := range []mirror.Transaction{parent, first, second} {
		tr, ok := transfer.From(tx, grantAccount, usdc)
		if !ok {
			t.Fatalf("no transfer of the grant's account in %+v", tx)
		}
		page = append(page, tr)
	}

	// A page can end at the transaction and the next begin with its child
	// records. Reading either again, as after a crash, changes nothing.
	save(t, ctx, s, page[0])
	save(t, ctx, s, page[1:]...)
	save(t, ctx, s, page...)
	save(t, ctx, s, page[1:]...)
	if got := storedTransfers(t, ctx, s); !reflect.DeepEqual(got, page) {
		t.Errorf("transfers = %+v\nwant %+v", got, page)
	}

	saveReceipts(t, ctx, s, rcpt(1, parent.Consensus+3, provider, parent.ID, "10000"))
	equalMaps(t, "payment", states(t, ctx, s, view), map[string]string{parent.ID: "matched #1"})
	if rows, err := s.Payments(ctx, view, Page{Limit: 10}, ""); err != nil || len(rows) != 1 || rows[0].Consensus != parent.Consensus {
		t.Errorf("payments = %+v, %v; want the transaction itself", rows, err)
	}
	if rows, err := s.Receipts(ctx, view, Page{Limit: 10}); err != nil || len(rows) != 1 || rows[0].Reason != "" {
		t.Errorf("receipts = %+v, %v; want one valid receipt", rows, err)
	}
}

// Payments of one grant are those out of its account, paged as all payments
// are.
func TestPaymentsOfAGrant(t *testing.T) {
	s, ctx := open(t)
	const (
		other        = "grant-618cd77275eef0b0"
		otherAccount = "0.0.11728979"
	)
	saveFeed(t, s, 2, []grant.Grant{accepted(t, 1, grantID, grantAccount, spendBy), accepted(t, 2, other, otherAccount, spendBy)})
	// Out of the two accounts in turn.
	for i := range int64(5) {
		tr := pay(facilitated(100+i), t0+i, 100+i)
		if i%2 == 1 {
			tr.Account = otherAccount
		}
		save(t, ctx, s, tr)
	}

	list := func(grantID string, page Page) ([]string, []int64) {
		t.Helper()
		rows, err := s.Payments(ctx, view, page, grantID)
		if err != nil {
			t.Fatal(err)
		}
		var got []string
		var ids []int64
		for _, p := range rows {
			got = append(got, fmt.Sprintf("%s %s %d", p.GrantID, p.Payer, p.Amount))
			ids = append(ids, p.ID)
		}
		return got, ids
	}
	ours := func(amount int) string { return fmt.Sprintf("%s %s %d", grantID, grantAccount, amount) }
	theirs := func(amount int) string { return fmt.Sprintf("%s %s %d", other, otherAccount, amount) }

	for _, c := range []struct {
		grantID string
		want    []string
	}{
		{"", []string{ours(104), theirs(103), ours(102), theirs(101), ours(100)}},
		{grantID, []string{ours(104), ours(102), ours(100)}},
		{other, []string{theirs(103), theirs(101)}},
		{"grant-unknown", nil},
	} {
		if got, _ := list(c.grantID, Page{Limit: 10}); !slices.Equal(got, c.want) {
			t.Errorf("payments of %q = %v, want %v", c.grantID, got, c.want)
		}
	}
	first, ids := list(grantID, Page{Limit: 2})
	second, _ := list(grantID, Page{Limit: 2, Before: ids[1]})
	if want := []string{ours(104), ours(102), ours(100)}; !slices.Equal(slices.Concat(first, second), want) {
		t.Errorf("pages of %s = %v %v, want %v", grantID, first, second, want)
	}
}

// Only the grants of the view's feed and operator pay. A debit of an account
// another operator opened, of a grant on another topic or of an account that
// is no grant's is no payment there, and a receipt that names one names no
// payment.
func TestPaymentsOfOtherGrants(t *testing.T) {
	s, ctx := openGranted(t)
	const (
		elsewhere = "0.0.11730527"
		theirs    = "0.0.11728980" // the account of a grant the stranger opened
		farAway   = "0.0.11728981" // the account of a grant on another topic
	)
	ofStranger := accepted(t, 2, "grant-stranger", theirs, spendBy)
	ofStranger.CreationTxID = stranger + "-1796390511-532265363"
	if err := s.SaveFeed(ctx, FeedSource(feed, stranger), 2, []grant.Grant{ofStranger}, nil); err != nil {
		t.Fatal(err)
	}
	onOtherTopic := accepted(t, 3, "grant-elsewhere", farAway, spendBy)
	onOtherTopic.Topic = elsewhere
	if err := s.SaveFeed(ctx, FeedSource(elsewhere, operator), 3, []grant.Grant{onOtherTopic}, nil); err != nil {
		t.Fatal(err)
	}

	var txs []string
	for i, account := range []string{grantAccount, theirs, farAway, oldPayer} {
		tr := pay(facilitated(int64(100+i)), t0+int64(i), 100)
		tr.Account = account
		save(t, ctx, s, tr)
		saveReceipts(t, ctx, s, rcpt(int64(i+1), t0+int64(i)+1, provider, tr.TxID, "100"))
		txs = append(txs, tr.TxID)
	}

	equalMaps(t, "payment", states(t, ctx, s, view), map[string]string{txs[0]: "matched #1"})
	equalMaps(t, "receipt", reasons(t, ctx, s, view), map[int64]string{1: "valid", 2: NoTransfer, 3: NoTransfer, 4: NoTransfer})
	for _, id := range []string{"grant-stranger", "grant-elsewhere"} {
		if rows, err := s.Payments(ctx, view, Page{Limit: 10}, id); err != nil || len(rows) != 0 {
			t.Errorf("payments of %s = %+v, %v; want none", id, rows, err)
		}
	}

	// Set to the stranger or to the other topic, the indexer shows the
	// payments of the grants there.
	v := view
	v.Operator = stranger
	equalMaps(t, "payment of the stranger", states(t, ctx, s, v), map[string]string{txs[1]: "matched #2"})
	v = view
	v.Feed = elsewhere
	equalMaps(t, "payment on the other topic", states(t, ctx, s, v), map[string]string{txs[2]: "matched #3"})
}

// Every kind of receipt that must not match, next to the ones that must.
// Receipts are saved before the payments they name, as happens when the
// receipt log is read first in a pass.
func TestReceiptsMatchPayments(t *testing.T) {
	s, ctx := openGranted(t)
	const (
		griefed  = "0.0.7162784-1000-000000001"
		twice    = "0.0.7162784-2000-000000001"
		wrongAmt = "0.0.7162784-3000-000000001"
		late     = "0.0.7162784-4000-000000001"
		edge     = "0.0.7162784-5000-000000001"
		none     = "0.0.7162784-6000-000000001"
		unknown  = "0.0.7162784-9999-000000001"
	)
	minute := time.Minute.Nanoseconds()
	at := func(minutes int64) int64 { return t0 + minutes*minute }

	saveReceipts(t, ctx, s,
		rcpt(1, at(0)+1, stranger, griefed, "100"),                    // junk posted before the provider
		rcpt(2, at(0)+2, provider, griefed, "100"),                    // the real one
		rcpt(3, at(10)+1, provider, twice, "100"),                     // first for its payment
		rcpt(4, at(10)+2, provider, twice, "100"),                     // second for the same payment
		rcpt(5, at(20)+1, provider, wrongAmt, "90"),                   // another amount
		rcpt(6, at(30)+1, provider, unknown, "100"),                   // names no transfer
		rcpt(7, at(40)+window.Nanoseconds()+1, provider, late, "100"), // one nanosecond late
		rcpt(8, at(50)+window.Nanoseconds(), provider, edge, "100"),   // on the last nanosecond
		rcpt(9, at(50)+window.Nanoseconds()+5, provider, edge, "100"), // and a late copy of it
	)
	save(t, ctx, s,
		pay(griefed, at(0), 100),
		pay(twice, at(10), 100),
		pay(wrongAmt, at(20), 100),
		pay(late, at(40), 100),
		pay(edge, at(50), 100),
		pay(none, at(60), 100),
	)
	// The receipt log was read to its end long after every window.
	if err := s.Checked(ctx, TopicSource(topic), at(120)); err != nil {
		t.Fatal(err)
	}

	equalMaps(t, "payment", states(t, ctx, s, view), map[string]string{
		griefed:  "matched #2",
		twice:    "matched #3",
		wrongAmt: Unmatched,
		late:     Unmatched,
		edge:     "matched #8",
		none:     Unmatched,
	})
	equalMaps(t, "receipt", reasons(t, ctx, s, view), map[int64]string{
		1: NotFromPayee,
		2: "valid",
		3: "valid",
		4: Duplicate,
		5: AmountMismatch,
		6: NoTransfer,
		7: Late,
		8: "valid",
		9: Duplicate,
	})
}

// A payment is looked up by its transaction ID as the list gives it, with the
// message of the receipt that matched it, and no message while none did.
func TestPaymentLookup(t *testing.T) {
	s, ctx := openGranted(t)
	const (
		griefed  = "0.0.7162784-1000-000000001"
		twice    = "0.0.7162784-2000-000000001"
		wrongAmt = "0.0.7162784-3000-000000001"
		late     = "0.0.7162784-4000-000000001"
		foreign  = "0.0.7162784-5000-000000001"
		none     = "0.0.7162784-6000-000000001"
		fresh    = "0.0.7162784-7000-000000001"
		unknown  = "0.0.7162784-9999-000000001"
		refund   = "0.0.11700642-8000-000000001"
	)
	minute := time.Minute.Nanoseconds()
	at := func(minutes int64) int64 { return t0 + minutes*minute }
	// posted is a receipt whose message tells it from the others, with text
	// that must come back as it went in.
	posted := func(r receipt.Receipt) receipt.Receipt {
		r.Message = fmt.Appendf(nil, `{"amount":%q,"model":"a\u0000b é #%d","txId":%q}`, r.Amount, r.Sequence, r.TxID)
		return r
	}

	save(t, ctx, s,
		pay(griefed, at(0), 100),
		pay(twice, at(10), 100),
		pay(wrongAmt, at(20), 100),
		pay(late, at(40), 100),
		pay(foreign, at(50), 100),
		pay(none, at(60), 100),
		pay(fresh, at(120), 100),
	)
	// A refund: a debit of the grant's account whose fee the operator paid.
	back := pay(refund, at(121), 100)
	back.FeePayer = operator
	save(t, ctx, s, back)
	saveReceipts(t, ctx, s,
		posted(rcpt(1, at(0)+1, stranger, griefed, "100")),                    // junk posted before the provider
		posted(rcpt(2, at(0)+2, provider, griefed, "100")),                    // the real one
		posted(rcpt(3, at(10)+1, provider, twice, "100")),                     // first for its payment
		posted(rcpt(4, at(10)+2, provider, twice, "100")),                     // second for the same payment
		posted(rcpt(5, at(20)+1, provider, wrongAmt, "90")),                   // another amount
		posted(rcpt(6, at(40)+window.Nanoseconds()+1, provider, late, "100")), // one nanosecond late
		posted(rcpt(7, at(50)+1, stranger, foreign, "100")),                   // not from the payee
		posted(rcpt(8, at(121)+1, provider, refund, "100")),                   // names no payment
	)
	// The receipt log was read to its end after every window but the last
	// payment's.
	if err := s.Checked(ctx, TopicSource(topic), at(120)); err != nil {
		t.Fatal(err)
	}

	listed := map[string]PaymentRow{}
	rows, err := s.Payments(ctx, view, Page{Limit: 100}, "")
	if err != nil {
		t.Fatal(err)
	}
	for _, p := range rows {
		listed[p.TxID] = p
	}
	message := func(seq int64, txID, amount string) string {
		return string(posted(rcpt(seq, 0, "", txID, amount)).Message)
	}
	for _, test := range []struct {
		txID, status string
		// sequence is the matched receipt's, 0 for none.
		sequence int64
	}{
		{griefed, Matched, 2},
		{twice, Matched, 3},
		{wrongAmt, Unmatched, 0},
		{late, Unmatched, 0},
		{foreign, Unmatched, 0},
		{none, Unmatched, 0},
		{fresh, Settled, 0},
	} {
		got, found, err := s.Payment(ctx, view, test.txID)
		if err != nil || !found {
			t.Fatalf("payment %s: found %v, %v", test.txID, found, err)
		}
		if got.Status != test.status || got.GrantID != grantID || got.Payee != provider || got.Amount != 100 {
			t.Errorf("payment %s = %+v, want %s", test.txID, got.PaymentRow, test.status)
		}
		if !reflect.DeepEqual(got.PaymentRow, listed[test.txID]) {
			t.Errorf("payment %s = %+v, listed as %+v", test.txID, got.PaymentRow, listed[test.txID])
		}
		if test.sequence == 0 {
			if got.Receipt != nil || got.Message != nil {
				t.Errorf("payment %s: receipt %+v, message %q, want none", test.txID, got.Receipt, got.Message)
			}
			continue
		}
		if want := message(test.sequence, test.txID, "100"); got.Receipt == nil || got.Receipt.Sequence != test.sequence ||
			string(got.Message) != want {
			t.Errorf("payment %s: receipt %+v, message %s, want #%d, %s", test.txID, got.Receipt, got.Message, test.sequence, want)
		}
	}

	// No transfer has the ID, or one that is not a payment.
	for _, txID := range []string{unknown, refund, "", "0.0.7162784-1000-000000001 "} {
		if got, found, err := s.Payment(ctx, view, txID); err != nil || found {
			t.Errorf("payment %q: found %v, %v: %+v", txID, found, err, got)
		}
	}
	// The view decides what a payment is, and which receipts count.
	for name, v := range map[string]View{
		"another facilitator": {Asset: usdc, Topic: topic, Window: window, Lag: lag, Feed: feed, Operator: operator, Facilitator: stranger},
		"another operator":    {Asset: usdc, Topic: topic, Window: window, Lag: lag, Feed: feed, Operator: stranger, Facilitator: facilitator},
		"another asset":       {Asset: "0.0.5555", Topic: topic, Window: window, Lag: lag, Feed: feed, Operator: operator, Facilitator: facilitator},
	} {
		if _, found, err := s.Payment(ctx, v, griefed); err != nil || found {
			t.Errorf("%s: found %v, %v", name, found, err)
		}
	}
	elsewhere := view
	elsewhere.Topic = "0.0.11730527"
	if got, found, err := s.Payment(ctx, elsewhere, griefed); err != nil || !found || got.Status != Settled || got.Message != nil {
		t.Errorf("on another receipt topic: %+v, found %v, %v", got, found, err)
	}
	narrow := view
	narrow.Window = 1
	if got, found, err := s.Payment(ctx, narrow, griefed); err != nil || !found || got.Status != Unmatched || got.Message != nil {
		t.Errorf("with a window of 1 ns: %+v, found %v, %v", got, found, err)
	}
}

// A payment with no receipt stays settled until the receipt log has been read
// to its end at least the window plus the lag after it.
func TestUnmatchedWaitsForTheReceiptLog(t *testing.T) {
	s, ctx := openGranted(t)
	const tx = "0.0.7162784-1000-000000001"
	save(t, ctx, s, pay(tx, t0, 100))
	deadline := t0 + (window + lag).Nanoseconds()

	status := func() string {
		t.Helper()
		return states(t, ctx, s, view)[tx]
	}
	if got := status(); got != Settled {
		t.Errorf("never read: %q", got)
	}
	if err := s.Checked(ctx, TopicSource(topic), deadline-1); err != nil {
		t.Fatal(err)
	}
	if got := status(); got != Settled {
		t.Errorf("read a nanosecond too early: %q", got)
	}
	// Another topic's reading says nothing about this one.
	if err := s.Checked(ctx, TopicSource("0.0.11730527"), deadline); err != nil {
		t.Fatal(err)
	}
	if got := status(); got != Settled {
		t.Errorf("another topic read: %q", got)
	}
	if err := s.Checked(ctx, TopicSource(topic), deadline); err != nil {
		t.Fatal(err)
	}
	if got := status(); got != Unmatched {
		t.Errorf("read at the deadline: %q", got)
	}
	// The time only moves forward.
	if err := s.Checked(ctx, TopicSource(topic), t0); err != nil {
		t.Fatal(err)
	}
	if got := status(); got != Unmatched {
		t.Errorf("after an older time: %q", got)
	}
	// Checked keeps the cursor where it was.
	if got, err := s.Cursor(ctx, TopicSource(topic)); err != nil || got != 0 {
		t.Errorf("cursor = %d, %v; want 0", got, err)
	}
}

// Reading a page of the receipt log again changes nothing: the first receipt
// stays the first one.
func TestSaveReceiptsIsIdempotent(t *testing.T) {
	s, ctx := openGranted(t)
	const tx = "0.0.7162784-1000-000000001"
	page := []receipt.Receipt{rcpt(1, t0+1, provider, tx, "100"), rcpt(2, t0+2, provider, tx, "100")}

	for range 2 {
		if err := s.SaveReceipts(ctx, TopicSource(topic), 2, page); err != nil {
			t.Fatal(err)
		}
	}
	save(t, ctx, s, pay(tx, t0, 100))

	equalMaps(t, "payment", states(t, ctx, s, view), map[string]string{tx: "matched #1"})
	equalMaps(t, "receipt", reasons(t, ctx, s, view), map[int64]string{1: "valid", 2: Duplicate})
	if got, err := s.Cursor(ctx, TopicSource(topic)); err != nil || got != 2 {
		t.Errorf("cursor = %d, %v; want 2", got, err)
	}
}

// Receipts on another topic neither match payments nor make a receipt on the
// read topic a duplicate.
func TestReceiptsOfAnotherTopic(t *testing.T) {
	s, ctx := openGranted(t)
	const tx = "0.0.7162784-1000-000000001"
	other := rcpt(1, t0+1, provider, tx, "100")
	other.Topic = "0.0.11730527"
	if err := s.SaveReceipts(ctx, TopicSource(other.Topic), 1, []receipt.Receipt{other}); err != nil {
		t.Fatal(err)
	}
	save(t, ctx, s, pay(tx, t0, 100))

	equalMaps(t, "payment", states(t, ctx, s, view), map[string]string{tx: Settled})
	equalMaps(t, "receipt", reasons(t, ctx, s, view), map[int64]string{})

	saveReceipts(t, ctx, s, rcpt(5, t0+2, provider, tx, "100"))
	equalMaps(t, "payment", states(t, ctx, s, view), map[string]string{tx: "matched #5"})
	equalMaps(t, "receipt", reasons(t, ctx, s, view), map[int64]string{5: "valid"})
}

// A receipt is listed as it was posted, with where and when.
func TestReceiptsAreListedAsPosted(t *testing.T) {
	s, ctx := open(t)
	r := rcpt(3, t0+7, provider, "0.0.7162784-1000-000000001", "9223372036854775808")
	// JSON escapes Postgres would refuse as jsonb, and text beyond ASCII.
	r.Message = []byte(`{"model":"a\u0000b é ` + " " + `"}`)
	saveReceipts(t, ctx, s, r)

	rows, err := s.Receipts(ctx, view, Page{Limit: 10})
	if err != nil {
		t.Fatal(err)
	}
	if len(rows) != 1 {
		t.Fatalf("receipts = %+v", rows)
	}
	got := rows[0]
	if got.Topic != topic || got.Sequence != 3 || got.Consensus != t0+7 || got.PostedBy != provider ||
		got.TxID != r.TxID || got.Amount != r.Amount || string(got.Message) != string(r.Message) || got.Reason != NoTransfer {
		t.Errorf("receipt = %+v\nwant %+v", got, r)
	}
}

// Receipts are listed newest first, up to the limit.
func TestReceiptsLimit(t *testing.T) {
	s, ctx := open(t)
	saveReceipts(t, ctx, s,
		rcpt(1, t0+1, provider, "0.0.7162784-1-000000001", "1"),
		rcpt(2, t0+2, provider, "0.0.7162784-2-000000001", "1"),
		rcpt(3, t0+3, provider, "0.0.7162784-3-000000001", "1"),
	)
	rows, err := s.Receipts(ctx, view, Page{Limit: 2})
	if err != nil {
		t.Fatal(err)
	}
	if len(rows) != 2 || rows[0].Sequence != 3 || rows[1].Sequence != 2 {
		t.Errorf("receipts = %+v", rows)
	}
}

// A restart finds the tables in place and keeps what is in them.
func TestOpenAgainKeepsTheRows(t *testing.T) {
	databaseURL, ctx := database(t)
	tx := facilitated(100)

	for run := range 2 {
		s, err := Open(ctx, databaseURL)
		if err != nil {
			t.Fatalf("run %d: %v", run, err)
		}
		if run == 0 {
			saveFeed(t, s, 1, []grant.Grant{accepted(t, 1, grantID, grantAccount, spendBy)})
			save(t, ctx, s, pay(tx, t0, 1000))
			saveReceipts(t, ctx, s, rcpt(1, t0+1, provider, tx, "1000"))
			if err := s.Checked(ctx, TopicSource(topic), t0+2); err != nil {
				t.Fatal(err)
			}
		}
		if cursor, err := s.Cursor(ctx, source); err != nil || cursor != t0 {
			t.Errorf("run %d: cursor = %d, %v", run, cursor, err)
		}
		if cursor, err := s.Cursor(ctx, TopicSource(topic)); err != nil || cursor != 1 {
			t.Errorf("run %d: topic cursor = %d, %v", run, cursor, err)
		}
		equalMaps(t, fmt.Sprintf("run %d: payment", run), states(t, ctx, s, view), map[string]string{tx: "matched #1"})
		// The first start applies every migration, the second none.
		if applied := s.Applied(); (run == 0) != (len(applied) == len(migrationFiles(t))) || (run == 1 && len(applied) != 0) {
			t.Errorf("run %d: applied %v", run, applied)
		}
		s.Close()
	}
}

func migrationFiles(t *testing.T) []string {
	t.Helper()
	files, err := fs.Glob(migrations, "migrations/*.sql")
	if err != nil || len(files) == 0 {
		t.Fatalf("migrations: %v, %v", files, err)
	}
	return files
}

// tables lists the tables of the test's schema, by name.
func tables(t *testing.T, ctx context.Context, pool *pgxpool.Pool) []string {
	t.Helper()
	rows, err := pool.Query(ctx, `SELECT table_name::text FROM information_schema.tables
		WHERE table_schema = current_schema() AND table_name <> 'goose_db_version' ORDER BY table_name`)
	if err != nil {
		t.Fatal(err)
	}
	names, err := pgx.CollectRows(rows, pgx.RowTo[string])
	if err != nil {
		t.Fatal(err)
	}
	return names
}

// Other services migrate in the same database, and an advisory lock is
// per database: with goose's default key their migrations would wait for each
// other.
func TestMigrationLockIsOurOwn(t *testing.T) {
	if migrationLockID == lock.DefaultLockID {
		t.Errorf("migrationLockID is goose's default, %d", lock.DefaultLockID)
	}
}

// The pool has maxConns connections, 5, as deploy/dokploy/README.md says;
// a URL that cannot be read gives an error without its password.
func TestPoolConfig(t *testing.T) {
	cfg, err := poolConfig("postgres://u:secret@127.0.0.1:5432/d")
	if err != nil {
		t.Fatal(err)
	}
	if cfg.MaxConns != 5 {
		t.Errorf("MaxConns = %d, want 5", cfg.MaxConns)
	}
	if _, err := poolConfig("postgres://u:secret@127.0.0.1:port/d"); err == nil || strings.Contains(err.Error(), "secret") {
		t.Errorf("poolConfig of a bad URL: %v", err)
	}
}

// Every migration can be undone and done again.
func TestMigrationsGoDownAndUp(t *testing.T) {
	s, ctx := open(t)
	provider, err := migrator(s.pool)
	if err != nil {
		t.Fatal(err)
	}
	defer provider.Close()

	latest, err := provider.GetDBVersion(ctx)
	if err != nil || latest != int64(len(migrationFiles(t))) {
		t.Fatalf("version after Open = %d, %v", latest, err)
	}
	if _, err := provider.DownTo(ctx, 0); err != nil {
		t.Fatalf("down: %v", err)
	}
	if got := tables(t, ctx, s.pool); len(got) != 0 {
		t.Errorf("tables after down = %v", got)
	}
	if _, err := provider.Up(ctx); err != nil {
		t.Fatalf("up again: %v", err)
	}
	save(t, ctx, s, pay(facilitated(100), t0, 1000))
}

// A database made before goose holds the tables already; the first migration
// takes it over and keeps its rows. Its transfers cursors go with the
// payments, as in any database from before transfers.
func TestOpenTakesOverADatabaseFromBeforeGoose(t *testing.T) {
	databaseURL, ctx := database(t)
	raw, err := migrations.ReadFile("migrations/00001_init.sql")
	if err != nil {
		t.Fatal(err)
	}
	up, _, found := strings.Cut(string(raw), "-- +goose Down")
	if !found {
		t.Fatal("no Down section in 00001_init.sql")
	}
	conn, err := pgx.Connect(ctx, databaseURL)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := conn.Exec(ctx, up); err != nil {
		t.Fatal(err)
	}
	for _, source := range []string{TopicSource(topic), TransfersSource(oldPayer, usdc)} {
		if _, err := conn.Exec(ctx, `INSERT INTO cursors (source, position) VALUES ($1, 42)`, source); err != nil {
			t.Fatal(err)
		}
	}
	conn.Close(ctx)

	s, err := Open(ctx, databaseURL)
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()
	if got, err := s.Cursor(ctx, TopicSource(topic)); err != nil || got != 42 {
		t.Errorf("topic cursor = %d, %v; want 42", got, err)
	}
	if got, err := s.Cursor(ctx, TransfersSource(oldPayer, usdc)); err != nil || got != 0 {
		t.Errorf("transfers cursor = %d, %v; want 0", got, err)
	}
	if applied := s.Applied(); len(applied) == 0 || applied[0] != "00001_init.sql" {
		t.Errorf("applied = %v", applied)
	}
}

// The URL holds the password, so an error must not repeat it.
func TestOpenRefusesABadURL(t *testing.T) {
	_, err := Open(context.Background(), "postgres://indexer:secret-password@localhost:port/indexer")
	if err == nil {
		t.Fatal("no error")
	}
	if got := err.Error(); got != "store: the database URL cannot be read" {
		t.Errorf("error = %q", got)
	}
}

// Pages follow each other by ID, newest first, with nothing left out or read
// twice, also when new entries arrive between two pages.
func TestPages(t *testing.T) {
	s, ctx := openGranted(t)
	for i := range int64(5) {
		tx := facilitated(100 + i)
		save(t, ctx, s, pay(tx, t0+i, 100))
		saveReceipts(t, ctx, s, rcpt(i+1, t0+i, provider, tx, "100"))
	}

	paymentIDs := func(page Page) []int64 {
		t.Helper()
		rows, err := s.Payments(ctx, view, page, "")
		if err != nil {
			t.Fatal(err)
		}
		var ids []int64
		for _, r := range rows {
			ids = append(ids, r.ID)
		}
		return ids
	}
	receiptIDs := func(page Page) []int64 {
		t.Helper()
		rows, err := s.Receipts(ctx, view, page)
		if err != nil {
			t.Fatal(err)
		}
		var ids []int64
		for _, r := range rows {
			ids = append(ids, r.ID)
		}
		return ids
	}

	for name, ids := range map[string]func(Page) []int64{"payments": paymentIDs, "receipts": receiptIDs} {
		all := ids(Page{Limit: 10})
		if len(all) != 5 || !slices.IsSortedFunc(all, func(a, b int64) int { return int(b - a) }) {
			t.Fatalf("%s: all = %v, want 5 IDs, newest first", name, all)
		}
		first := ids(Page{Limit: 2})
		second := ids(Page{Limit: 2, Before: first[1]})
		third := ids(Page{Limit: 2, Before: second[1]})
		if got := slices.Concat(first, second, third); !slices.Equal(got, all) {
			t.Errorf("%s: pages %v %v %v, want %v", name, first, second, third, all)
		}
		if rest := ids(Page{Limit: 2, Before: third[0]}); len(rest) != 0 {
			t.Errorf("%s: past the last page: %v", name, rest)
		}
	}

	// A payment stored after the first page was read comes first and leaves
	// the later pages as they were.
	first := paymentIDs(Page{Limit: 2})
	save(t, ctx, s, pay(facilitated(200), t0+100, 100))
	if got := paymentIDs(Page{Limit: 2, Before: first[1]}); len(got) != 2 || got[0] != first[1]-1 {
		t.Errorf("second page after a new payment = %v", got)
	}
	if newest := paymentIDs(Page{Limit: 1}); newest[0] <= first[0] {
		t.Errorf("newest = %v, first page was %v", newest, first)
	}
}

// storeOldPayment stores a payment as the indexer stored them before 00004,
// in a database migrated to before it.
func storeOldPayment(t *testing.T, ctx context.Context, pool *pgxpool.Pool, txID string, consensus int64) {
	t.Helper()
	if _, err := pool.Exec(ctx, `INSERT INTO payments (tx_id, consensus_ns, payer, payee, asset, amount) VALUES ($1, $2, $3, $4, $5, 100)`,
		txID, consensus, oldPayer, provider, usdc); err != nil {
		t.Fatal(err)
	}
}

// Rows stored before the IDs existed are numbered by consensus time, and new
// rows count on from there.
func TestIDsForRowsFromBefore(t *testing.T) {
	databaseURL, ctx := database(t)
	pool, err := pgxpool.New(ctx, databaseURL)
	if err != nil {
		t.Fatal(err)
	}
	defer pool.Close()
	goose, err := migrator(pool)
	if err != nil {
		t.Fatal(err)
	}
	defer goose.Close()
	if _, err := goose.UpTo(ctx, 1); err != nil {
		t.Fatal(err)
	}
	// Stored in another order than consensus, as two accounts read in turn
	// can be.
	for _, n := range []int64{3, 1, 2} {
		storeOldPayment(t, ctx, pool, fmt.Sprintf("0.0.7-%d-000000001", n), t0+n)
	}
	for _, r := range []receipt.Receipt{rcpt(2, t0+5, provider, "0.0.7-2-000000001", "100"), rcpt(1, t0+4, provider, "0.0.7-1-000000001", "100")} {
		if _, err := pool.Exec(ctx, `INSERT INTO receipts (topic_id, seq, consensus_ns, posted_by, tx_id, amount, duplicate, message) VALUES ($1, $2, $3, $4, $5, $6, false, $7)`,
			r.Topic, r.Sequence, r.Consensus, r.PostedBy, r.TxID, r.Amount, string(r.Message)); err != nil {
			t.Fatal(err)
		}
	}
	if _, err := goose.UpTo(ctx, 2); err != nil {
		t.Fatal(err)
	}
	storeOldPayment(t, ctx, pool, "0.0.7-4-000000001", t0+4)

	rows, err := pool.Query(ctx, `SELECT id::text || ':' || tx_id FROM payments ORDER BY id DESC`)
	if err != nil {
		t.Fatal(err)
	}
	got, err := pgx.CollectRows(rows, pgx.RowTo[string])
	if err != nil {
		t.Fatal(err)
	}
	want := []string{"4:0.0.7-4-000000001", "3:0.0.7-3-000000001", "2:0.0.7-2-000000001", "1:0.0.7-1-000000001"}
	if !slices.Equal(got, want) {
		t.Errorf("payments = %v, want %v", got, want)
	}

	if _, err := goose.Up(ctx); err != nil {
		t.Fatal(err)
	}
	s := &Store{pool: pool}
	saveReceipts(t, ctx, s, rcpt(3, t0+6, provider, "0.0.7-4-000000001", "100"))
	receipts, err := s.Receipts(ctx, view, Page{Limit: 10})
	if err != nil {
		t.Fatal(err)
	}
	got = nil
	for _, r := range receipts {
		got = append(got, fmt.Sprintf("%d:%d", r.ID, r.Sequence))
	}
	if want := []string{"3:3", "2:2", "1:1"}; !slices.Equal(got, want) {
		t.Errorf("receipts = %v, want %v", got, want)
	}
}

// shape describes a table as its migrations made it: columns in order,
// constraints and indexes, without the schema's name.
func shape(t *testing.T, ctx context.Context, pool *pgxpool.Pool, table string) []string {
	t.Helper()
	rows, err := pool.Query(ctx, `
		SELECT d FROM (
		       SELECT 1 AS kind, ordinal_position AS n,
		              format('column %s %s nullable=%s identity=%s %s', column_name, data_type, is_nullable,
		                     is_identity, identity_generation) AS d
		       FROM information_schema.columns
		       WHERE table_schema = current_schema() AND table_name::text = $1::text
		       UNION ALL
		       SELECT 2, 0, format('constraint %s %s', conname, pg_get_constraintdef(oid))
		       FROM pg_constraint WHERE conrelid = to_regclass($1::text)
		       UNION ALL
		       SELECT 3, 0, format('index %s', replace(indexdef, current_schema() || '.', ''))
		       FROM pg_indexes WHERE schemaname = current_schema() AND tablename::text = $1::text) described
		ORDER BY kind, n, d`, table)
	if err != nil {
		t.Fatal(err)
	}
	described, err := pgx.CollectRows(rows, pgx.RowTo[string])
	if err != nil {
		t.Fatal(err)
	}
	return described
}

// A database from before transfers holds payments read from one account and
// the cursors they were read by, beside receipts, grants and their cursors.
// The migration drops the payments and every transfers cursor and keeps the
// rest; the grants' accounts are read from their start. Down brings back an
// empty payments table as 00002 left it, and drops what was read since.
func TestTransferMigration(t *testing.T) {
	databaseURL, ctx := database(t)
	pool, err := pgxpool.New(ctx, databaseURL)
	if err != nil {
		t.Fatal(err)
	}
	defer pool.Close()
	goose, err := migrator(pool)
	if err != nil {
		t.Fatal(err)
	}
	defer goose.Close()
	if _, err := goose.UpTo(ctx, 3); err != nil {
		t.Fatal(err)
	}
	old := oldPayer + "-1796375000-000000001"
	storeOldPayment(t, ctx, pool, old, t0)
	before := &Store{pool: pool}
	saveReceipts(t, ctx, before, rcpt(1, t0+1, provider, old, "100"))
	if err := before.Checked(ctx, TopicSource(topic), t0+2); err != nil {
		t.Fatal(err)
	}
	saveFeed(t, before, 1, []grant.Grant{accepted(t, 1, grantID, grantAccount, spendBy)})
	for _, asset := range []string{usdc, "0.0.0"} {
		if _, err := pool.Exec(ctx, `INSERT INTO cursors (source, position) VALUES ($1, $2)`, TransfersSource(oldPayer, asset), t0); err != nil {
			t.Fatal(err)
		}
	}
	// The payments table as 00002 left it, from a database made at that
	// version.
	at2, ctx2 := database(t)
	pool2, err := pgxpool.New(ctx2, at2)
	if err != nil {
		t.Fatal(err)
	}
	defer pool2.Close()
	goose2, err := migrator(pool2)
	if err != nil {
		t.Fatal(err)
	}
	defer goose2.Close()
	if _, err := goose2.UpTo(ctx2, 2); err != nil {
		t.Fatal(err)
	}
	paymentsAt2 := shape(t, ctx2, pool2, "payments")

	s, err := Open(ctx, databaseURL)
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()
	if applied := s.Applied(); !slices.Equal(applied, []string{"00004_transfers.sql"}) {
		t.Errorf("applied = %v", applied)
	}
	if got, want := tables(t, ctx, s.pool), []string{"cursors", "grant_notices", "grants", "receipts", "transfers"}; !slices.Equal(got, want) {
		t.Errorf("tables = %v, want %v", got, want)
	}
	cursors := func() []string {
		t.Helper()
		rows, err := s.pool.Query(ctx, `SELECT source FROM cursors ORDER BY source`)
		if err != nil {
			t.Fatal(err)
		}
		sources, err := pgx.CollectRows(rows, pgx.RowTo[string])
		if err != nil {
			t.Fatal(err)
		}
		return sources
	}
	if got, want := cursors(), []string{FeedSource(feed, operator), TopicSource(topic)}; !slices.Equal(got, want) {
		t.Errorf("cursors = %v, want %v", got, want)
	}
	equalMaps(t, "payment", states(t, ctx, s, view), map[string]string{})
	equalMaps(t, "receipt", reasons(t, ctx, s, view), map[int64]string{1: NoTransfer})
	equalMaps(t, "grant", summaries(t, s, grantView), map[string]string{grantID: "live"})

	// The grant's account is read from its start, and its payments come.
	if got, err := s.Cursor(ctx, source); err != nil || got != 0 {
		t.Errorf("cursor of the grant's account = %d, %v", got, err)
	}
	tx := facilitated(100)
	save(t, ctx, s, pay(tx, t0+10, 100))
	equalMaps(t, "payment", states(t, ctx, s, view), map[string]string{tx: Settled})

	if _, err := goose.DownTo(ctx, 3); err != nil {
		t.Fatalf("down: %v", err)
	}
	if got, want := tables(t, ctx, pool), []string{"cursors", "grant_notices", "grants", "payments", "receipts"}; !slices.Equal(got, want) {
		t.Errorf("tables after down = %v, want %v", got, want)
	}
	if got := shape(t, ctx, pool, "payments"); !slices.Equal(got, paymentsAt2) {
		t.Errorf("payments after down:\n%s\nas 00002 left it:\n%s", strings.Join(got, "\n"), strings.Join(paymentsAt2, "\n"))
	}
	if n := count(t, before, "payments"); n != 0 {
		t.Errorf("%d payments after down", n)
	}
	if got, want := cursors(), []string{FeedSource(feed, operator), TopicSource(topic)}; !slices.Equal(got, want) {
		t.Errorf("cursors after down = %v, want %v", got, want)
	}
	// The indexer from before stores its payments again.
	storeOldPayment(t, ctx, pool, old, t0)

	if _, err := goose.Up(ctx); err != nil {
		t.Fatalf("up again: %v", err)
	}
	if n := count(t, before, "transfers"); n != 0 {
		t.Errorf("%d transfers after down and up", n)
	}
}
