package store

import (
	"context"
	"fmt"
	"io/fs"
	"net/url"
	"os"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/zelenevn/probono/backend/indexer/internal/payment"
	"github.com/zelenevn/probono/backend/indexer/internal/receipt"
)

const (
	usdc     = "0.0.429274"
	escrow   = "0.0.1001"
	provider = "0.0.2002"
	stranger = "0.0.6666"
	topic    = "0.0.11726414"
	source   = "transfers:" + escrow + ":" + usdc

	// t0 is a consensus time; the tests count from it.
	t0     = int64(1796402576_000000000)
	window = 5 * time.Minute
	lag    = 30 * time.Second
)

var view = View{Asset: usdc, Topic: topic, Window: window, Lag: lag}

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

func pay(txID string, consensus, amount int64) payment.Payment {
	return payment.Payment{TxID: txID, Consensus: consensus, Payer: escrow, Payee: provider, Asset: usdc, Amount: amount}
}

// rcpt is a receipt on the test topic.
func rcpt(seq int64, consensus int64, postedBy, txID, amount string) receipt.Receipt {
	return receipt.Receipt{
		Topic: topic, Sequence: seq, Consensus: consensus, PostedBy: postedBy, TxID: txID, Amount: amount,
		Message: fmt.Appendf(nil, `{"amount":%q,"txId":%q}`, amount, txID),
	}
}

func save(t *testing.T, ctx context.Context, s *Store, payments ...payment.Payment) {
	t.Helper()
	if err := s.Save(ctx, source, payments[len(payments)-1].Consensus, payments); err != nil {
		t.Fatal(err)
	}
}

func saveReceipts(t *testing.T, ctx context.Context, s *Store, receipts ...receipt.Receipt) {
	t.Helper()
	if err := s.SaveReceipts(ctx, TopicSource(topic), receipts[len(receipts)-1].Sequence, receipts); err != nil {
		t.Fatal(err)
	}
}

// states returns each payment's state and matching receipt, by transaction ID.
func states(t *testing.T, ctx context.Context, s *Store, v View) map[string]string {
	t.Helper()
	rows, err := s.Payments(ctx, v, Page{Limit: 1000})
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
	s, ctx := open(t)

	if got, err := s.Cursor(ctx, source); err != nil || got != 0 {
		t.Fatalf("cursor of a new source = %d, %v", got, err)
	}

	first := []payment.Payment{pay("0.0.7-100-000000001", 110, 1000), pay("0.0.7-200-000000001", 210, 2000)}
	if err := s.Save(ctx, source, 210, first); err != nil {
		t.Fatal(err)
	}
	hbar := pay("0.0.7-300-000000001", 310, 5)
	hbar.Asset = "0.0.0"
	largest := pay("0.0.7-320-000000001", 320, 9223372036854775807)
	if err := s.Save(ctx, source, 320, []payment.Payment{hbar, largest}); err != nil {
		t.Fatal(err)
	}

	if got, err := s.Cursor(ctx, source); err != nil || got != 320 {
		t.Errorf("cursor = %d, %v; want 320", got, err)
	}
	rows, err := s.Payments(ctx, view, Page{Limit: 10})
	if err != nil {
		t.Fatal(err)
	}
	// Newest first, the HBAR payment left out; nothing read from the
	// receipt log yet, so every payment is settled.
	want := []PaymentRow{{Payment: largest, Status: Settled}, {Payment: first[1], Status: Settled}, {Payment: first[0], Status: Settled}}
	if !slices.EqualFunc(rows, want, func(a, b PaymentRow) bool { return a.Payment == b.Payment && a.Status == b.Status && a.Receipt == nil }) {
		t.Errorf("payments = %+v\nwant %+v", rows, want)
	}
	if rows, err := s.Payments(ctx, view, Page{Limit: 2}); err != nil || len(rows) != 2 || rows[0].Consensus != 320 {
		t.Errorf("payments with limit 2 = %+v, %v", rows, err)
	}
}

// Reading a page again, as after a crash between the Mirror Node's answer and
// the commit, changes nothing.
func TestSaveIsIdempotent(t *testing.T) {
	s, ctx := open(t)
	page := []payment.Payment{pay("0.0.7-100-000000001", 110, 1000)}

	for range 2 {
		if err := s.Save(ctx, source, 110, page); err != nil {
			t.Fatal(err)
		}
	}
	// The same page saved under another source. (One transaction that pays
	// out of two escrow accounts would give two payments with one ID, and
	// only the first is kept; with one escrow that cannot happen.)
	if err := s.Save(ctx, TransfersSource(provider, usdc), 110, page); err != nil {
		t.Fatal(err)
	}

	rows, err := s.Payments(ctx, view, Page{Limit: 10})
	if err != nil {
		t.Fatal(err)
	}
	if len(rows) != 1 || rows[0].Payment != page[0] {
		t.Errorf("payments = %+v, want %+v", rows, page)
	}
}

func TestCursorOnlyMovesForward(t *testing.T) {
	s, ctx := open(t)

	for _, position := range []int64{200, 100} {
		if err := s.Save(ctx, source, position, nil); err != nil {
			t.Fatal(err)
		}
	}
	if got, err := s.Cursor(ctx, source); err != nil || got != 200 {
		t.Errorf("cursor = %d, %v; want 200", got, err)
	}
}

// A page is stored with its cursor or not at all.
func TestSaveIsAtomic(t *testing.T) {
	s, ctx := open(t)

	// The second payment breaks the amount check after the first went in.
	page := []payment.Payment{pay("0.0.7-100-000000001", 110, 1000), pay("0.0.7-200-000000001", 210, 0)}
	if err := s.Save(ctx, source, 210, page); err == nil {
		t.Fatal("Save stored a payment of zero")
	}

	if got, err := s.Cursor(ctx, source); err != nil || got != 0 {
		t.Errorf("cursor = %d, %v; want 0", got, err)
	}
	if rows, err := s.Payments(ctx, view, Page{Limit: 10}); err != nil || len(rows) != 0 {
		t.Errorf("payments = %+v, %v; want none", rows, err)
	}
}

// Every kind of receipt that must not match, next to the ones that must.
// Receipts are saved before the payments they name, as happens when the
// receipt log is read first in a pass.
func TestReceiptsMatchPayments(t *testing.T) {
	s, ctx := open(t)
	const (
		griefed  = "0.0.7-1000-000000001"
		twice    = "0.0.7-2000-000000001"
		wrongAmt = "0.0.7-3000-000000001"
		late     = "0.0.7-4000-000000001"
		edge     = "0.0.7-5000-000000001"
		none     = "0.0.7-6000-000000001"
		unknown  = "0.0.7-9999-000000001"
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

// A payment with no receipt stays settled until the receipt log has been read
// to its end at least the window plus the lag after it.
func TestUnmatchedWaitsForTheReceiptLog(t *testing.T) {
	s, ctx := open(t)
	const tx = "0.0.7-1000-000000001"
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
	s, ctx := open(t)
	const tx = "0.0.7-1000-000000001"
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
	s, ctx := open(t)
	const tx = "0.0.7-1000-000000001"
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
	r := rcpt(3, t0+7, provider, "0.0.7-1000-000000001", "9223372036854775808")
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
		rcpt(1, t0+1, provider, "0.0.7-1-000000001", "1"),
		rcpt(2, t0+2, provider, "0.0.7-2-000000001", "1"),
		rcpt(3, t0+3, provider, "0.0.7-3-000000001", "1"),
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
	const tx = "0.0.7-100-000000001"

	for run := range 2 {
		s, err := Open(ctx, databaseURL)
		if err != nil {
			t.Fatalf("run %d: %v", run, err)
		}
		if run == 0 {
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
	var tables int
	if err := s.pool.QueryRow(ctx, `SELECT count(*) FROM information_schema.tables
		WHERE table_schema = current_schema() AND table_name IN ('cursors', 'payments', 'receipts')`).Scan(&tables); err != nil || tables != 0 {
		t.Errorf("tables after down = %d, %v", tables, err)
	}
	if _, err := provider.Up(ctx); err != nil {
		t.Fatalf("up again: %v", err)
	}
	save(t, ctx, s, pay("0.0.7-100-000000001", t0, 1000))
}

// A database made before goose holds the tables already; the first migration
// takes it over and keeps its rows.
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
	if _, err := conn.Exec(ctx, `INSERT INTO cursors (source, position) VALUES ($1, 42)`, source); err != nil {
		t.Fatal(err)
	}
	conn.Close(ctx)

	s, err := Open(ctx, databaseURL)
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()
	if got, err := s.Cursor(ctx, source); err != nil || got != 42 {
		t.Errorf("cursor = %d, %v; want 42", got, err)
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
	s, ctx := open(t)
	for i := range int64(5) {
		tx := fmt.Sprintf("0.0.7-%d-000000001", 100+i)
		save(t, ctx, s, pay(tx, t0+i, 100))
		saveReceipts(t, ctx, s, rcpt(i+1, t0+i, provider, tx, "100"))
	}

	paymentIDs := func(page Page) []int64 {
		t.Helper()
		rows, err := s.Payments(ctx, view, page)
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
	save(t, ctx, s, pay("0.0.7-200-000000001", t0+100, 100))
	if got := paymentIDs(Page{Limit: 2, Before: first[1]}); len(got) != 2 || got[0] != first[1]-1 {
		t.Errorf("second page after a new payment = %v", got)
	}
	if newest := paymentIDs(Page{Limit: 1}); newest[0] <= first[0] {
		t.Errorf("newest = %v, first page was %v", newest, first)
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
	// Stored in another order than consensus, as two escrow accounts can be.
	for _, p := range []payment.Payment{pay("0.0.7-3-000000001", t0+3, 100), pay("0.0.7-1-000000001", t0+1, 100), pay("0.0.7-2-000000001", t0+2, 100)} {
		if _, err := pool.Exec(ctx, `INSERT INTO payments (tx_id, consensus_ns, payer, payee, asset, amount) VALUES ($1, $2, $3, $4, $5, $6)`,
			p.TxID, p.Consensus, p.Payer, p.Payee, p.Asset, p.Amount); err != nil {
			t.Fatal(err)
		}
	}
	for _, r := range []receipt.Receipt{rcpt(2, t0+5, provider, "0.0.7-2-000000001", "100"), rcpt(1, t0+4, provider, "0.0.7-1-000000001", "100")} {
		if _, err := pool.Exec(ctx, `INSERT INTO receipts (topic_id, seq, consensus_ns, posted_by, tx_id, amount, duplicate, message) VALUES ($1, $2, $3, $4, $5, $6, false, $7)`,
			r.Topic, r.Sequence, r.Consensus, r.PostedBy, r.TxID, r.Amount, string(r.Message)); err != nil {
			t.Fatal(err)
		}
	}
	if _, err := goose.Up(ctx); err != nil {
		t.Fatal(err)
	}

	s := &Store{pool: pool}
	save(t, ctx, s, pay("0.0.7-4-000000001", t0+4, 100))
	saveReceipts(t, ctx, s, rcpt(3, t0+6, provider, "0.0.7-4-000000001", "100"))

	rows, err := s.Payments(ctx, view, Page{Limit: 10})
	if err != nil {
		t.Fatal(err)
	}
	var got []string
	for _, r := range rows {
		got = append(got, fmt.Sprintf("%d:%s", r.ID, r.TxID))
	}
	want := []string{"4:0.0.7-4-000000001", "3:0.0.7-3-000000001", "2:0.0.7-2-000000001", "1:0.0.7-1-000000001"}
	if !slices.Equal(got, want) {
		t.Errorf("payments = %v, want %v", got, want)
	}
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
