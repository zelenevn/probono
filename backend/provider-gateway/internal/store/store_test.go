package store

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"net/url"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/pressly/goose/v3/lock"

	"github.com/zelenevn/probono/backend/provider-gateway/internal/receipt"
)

const (
	payment  = "0.0.1001-1796375473-000000001"
	payment2 = "0.0.1001-1796375474-000000001"
)

var schemas atomic.Int64

const (
	role         = "provider_gateway"
	rolePassword = "provider_gateway_test"
)

func adminURL(t *testing.T) string {
	t.Helper()
	databaseURL := os.Getenv("PROVIDER_GATEWAY_TEST_DATABASE_URL")
	if databaseURL == "" {
		t.Skip("PROVIDER_GATEWAY_TEST_DATABASE_URL is not set")
	}
	return databaseURL
}

func admin(t *testing.T, statements ...string) {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	conn, err := pgx.Connect(ctx, adminURL(t))
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close(ctx)
	for _, statement := range statements {
		if _, err := conn.Exec(ctx, statement); err != nil {
			t.Fatalf("%s: %v", statement, err)
		}
	}
}

func roleURL(t *testing.T, searchPath string) string {
	t.Helper()
	admin(t,
		`DO $$ BEGIN
		   IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '`+role+`') THEN
		     CREATE ROLE `+role+` LOGIN PASSWORD '`+rolePassword+`';
		   END IF;
		 END $$`,
		`CREATE SCHEMA IF NOT EXISTS `+role+` AUTHORIZATION `+role,
		`ALTER ROLE `+role+` SET search_path = `+role,
		`REVOKE ALL ON SCHEMA public FROM PUBLIC`,
	)
	u, err := url.Parse(adminURL(t))
	if err != nil {
		t.Fatal(err)
	}
	u.User = url.UserPassword(role, rolePassword)
	query := u.Query()
	query.Del("search_path")
	if searchPath != "" {
		query.Set("search_path", searchPath)
	}
	u.RawQuery = query.Encode()
	return u.String()
}

func database(t *testing.T) string {
	t.Helper()
	adminURL(t)
	schemaName := fmt.Sprintf("gateway_test_%d_%d_%d", os.Getpid(), time.Now().UnixNano(), schemas.Add(1))
	databaseURL := roleURL(t, schemaName)
	admin(t, "CREATE SCHEMA "+schemaName+" AUTHORIZATION "+role)
	t.Cleanup(func() { admin(t, "DROP SCHEMA "+schemaName+" CASCADE") })
	return databaseURL
}

func TestMigrationLockIsTheGateways(t *testing.T) {
	if migrationLockID == lock.DefaultLockID {
		t.Error("the migrations use goose's default lock, which every service in the database shares")
	}
}

func TestSchemaOfItsOwn(t *testing.T) {
	databaseURL := roleURL(t, "")
	admin(t, "DROP SCHEMA "+role+" CASCADE", "CREATE SCHEMA "+role+" AUTHORIZATION "+role)
	t.Cleanup(func() { admin(t, "DROP SCHEMA "+role+" CASCADE", "CREATE SCHEMA "+role+" AUTHORIZATION "+role) })
	s, _ := open(t, databaseURL, "")
	ctx, cancel := context.WithTimeout(context.Background(), 60*time.Second)
	defer cancel()
	if err := s.Prepare(ctx); err != nil {
		t.Fatal(err)
	}
	if err := s.Add(ctx, payment, []byte("one")); err != nil {
		t.Fatal(err)
	}
	rows, err := s.pool.Query(ctx, `SELECT table_schema, table_name FROM information_schema.tables WHERE table_name IN ('goose_db_version', 'receipts') ORDER BY table_name`)
	if err != nil {
		t.Fatal(err)
	}
	var got []string
	for rows.Next() {
		var schema, table string
		rows.Scan(&schema, &table)
		got = append(got, schema+"."+table)
	}
	if want := []string{role + ".goose_db_version", role + ".receipts"}; !slices.Equal(got, want) {
		t.Errorf("tables = %v, want %v", got, want)
	}
	if _, err := s.pool.Exec(ctx, `CREATE TABLE public.intruder (x int)`); err == nil {
		t.Error("the gateway's role can create tables in public")
	}
	var user string
	if err := s.pool.QueryRow(ctx, `SELECT current_user`).Scan(&user); err != nil || user != role {
		t.Errorf("current_user = %q, %v", user, err)
	}
}

type lockedWriter struct {
	mu sync.Mutex
	b  strings.Builder
}

func (w *lockedWriter) Write(p []byte) (int, error) {
	w.mu.Lock()
	defer w.mu.Unlock()
	return w.b.Write(p)
}

func (w *lockedWriter) String() string {
	w.mu.Lock()
	defer w.mu.Unlock()
	return w.b.String()
}

func open(t *testing.T, databaseURL, dir string) (*Store, *lockedWriter) {
	t.Helper()
	logs := &lockedWriter{}
	s, err := Open(databaseURL, dir, slog.New(slog.NewJSONHandler(logs, nil)))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(s.Close)
	return s, logs
}

func prepared(t *testing.T, databaseURL string) (*Store, context.Context) {
	t.Helper()
	s, _ := open(t, databaseURL, "")
	ctx, cancel := context.WithTimeout(context.Background(), 60*time.Second)
	t.Cleanup(cancel)
	if err := s.Prepare(ctx); err != nil {
		t.Fatal(err)
	}
	return s, ctx
}

type row struct {
	message    string
	attempt    *string
	validStart *time.Time
	failures   int
	due        bool
	lease      *string
	imported   bool
	posted     bool
	topicSeq   *int64
}

func get(t *testing.T, s *Store, ctx context.Context, p string) row {
	t.Helper()
	var r row
	var message []byte
	err := s.pool.QueryRow(ctx, `SELECT message, attempt, valid_start, failures, next_at <= now(), lease_token, imported, posted_at IS NOT NULL, topic_seq FROM receipts WHERE payment = $1`, p).
		Scan(&message, &r.attempt, &r.validStart, &r.failures, &r.due, &r.lease, &r.imported, &r.posted, &r.topicSeq)
	if err != nil {
		t.Fatal(err)
	}
	r.message = string(message)
	return r
}

func TestOpenKeepsThePasswordOutOfErrors(t *testing.T) {
	_, err := Open("postgres://gateway:db-secret-pw@db:5432/gateway?sslmode=bogus", "", slog.New(slog.DiscardHandler))
	if err == nil || strings.Contains(err.Error(), "db-secret-pw") {
		t.Errorf("Open = %v", err)
	}
}

func TestPoolIsCapped(t *testing.T) {
	s, err := Open("postgres://gateway:pw@127.0.0.1:1/gateway?pool_max_conns=50", "", slog.New(slog.DiscardHandler))
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()
	if got := s.pool.Config().MaxConns; got != 5 {
		t.Errorf("MaxConns = %d, want 5", got)
	}
}

func TestPrepareWithoutTheDatabaseFails(t *testing.T) {
	s, _ := open(t, "postgres://gateway:db-secret-pw@127.0.0.1:1/gateway?connect_timeout=2", "")
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	err := s.Prepare(ctx)
	if err == nil || strings.Contains(err.Error(), "db-secret-pw") {
		t.Errorf("Prepare = %v", err)
	}
	if err := s.Add(ctx, payment, []byte("one")); err == nil {
		t.Error("Add without the database succeeded")
	}
}

func TestMigrate(t *testing.T) {
	s, _ := open(t, database(t), "")
	ctx, cancel := context.WithTimeout(context.Background(), 60*time.Second)
	defer cancel()
	applied, err := s.Migrate(ctx)
	if err != nil || !slices.Equal(applied, []string{"00001_receipts.sql"}) {
		t.Fatalf("Migrate = %v, %v", applied, err)
	}
	applied, err = s.Migrate(ctx)
	if err != nil || len(applied) != 0 {
		t.Fatalf("second Migrate = %v, %v", applied, err)
	}
	var version int64
	if err := s.pool.QueryRow(ctx, `SELECT max(version_id) FROM goose_db_version WHERE is_applied`).Scan(&version); err != nil || version != 1 {
		t.Errorf("version = %d, %v", version, err)
	}
	if n, err := s.Pending(ctx); err != nil || n != 0 {
		t.Errorf("Pending = %d, %v", n, err)
	}
}

func TestAddClaimPostMark(t *testing.T) {
	s, ctx := prepared(t, database(t))
	now := time.Now().UTC().Truncate(time.Microsecond)
	if err := s.Add(ctx, payment, []byte(`{"n":1}`)); err != nil {
		t.Fatal(err)
	}
	if err := s.Add(ctx, payment, []byte(`{"n":"another"}`)); err != nil {
		t.Fatal(err)
	}
	if n, _ := s.Pending(ctx); n != 1 {
		t.Fatalf("Pending = %d", n)
	}
	e, err := s.Claim(ctx, time.Minute)
	if err != nil || e == nil {
		t.Fatalf("Claim = %+v, %v", e, err)
	}
	if e.Payment != payment || string(e.Message) != `{"n":1}` || e.Attempt != "" || e.Failures != 0 || e.Lease == "" {
		t.Errorf("claimed %+v", e)
	}
	if again, err := s.Claim(ctx, time.Minute); err != nil || again != nil {
		t.Errorf("claimed a leased receipt: %+v, %v", again, err)
	}
	e.Attempt, e.ValidStart = "0.0.5005@1796375500.1", now
	if err := s.SaveAttempt(ctx, e); err != nil {
		t.Fatal(err)
	}
	if r := get(t, s, ctx, payment); r.attempt == nil || *r.attempt != e.Attempt || !r.validStart.Equal(now) {
		t.Errorf("row = %+v", r)
	}
	if err := s.Posted(ctx, e, 42); err != nil {
		t.Fatal(err)
	}
	r := get(t, s, ctx, payment)
	if !r.posted || r.topicSeq == nil || *r.topicSeq != 42 || r.lease != nil || r.message != `{"n":1}` {
		t.Errorf("row = %+v", r)
	}
	if n, _ := s.Pending(ctx); n != 0 {
		t.Errorf("Pending = %d", n)
	}
	if e, err := s.Claim(ctx, time.Minute); err != nil || e != nil {
		t.Errorf("claimed a posted receipt: %+v, %v", e, err)
	}
	if err := s.Add(ctx, payment, []byte(`{"n":1}`)); err != nil {
		t.Fatal(err)
	}
	if n, _ := s.Pending(ctx); n != 0 {
		t.Errorf("a posted receipt was queued again: pending %d", n)
	}
}

func TestLeaseRunsOnTheDatabaseClock(t *testing.T) {
	s, ctx := prepared(t, database(t))
	s.Add(ctx, payment, []byte("one"))
	if _, err := s.Claim(ctx, time.Minute); err != nil {
		t.Fatal(err)
	}
	var inRange bool
	err := s.pool.QueryRow(ctx, `SELECT lease_until > now() + interval '55 seconds' AND lease_until <= now() + interval '60 seconds' FROM receipts WHERE payment = $1`, payment).Scan(&inRange)
	if err != nil || !inRange {
		t.Errorf("lease_until is not the database's now() + 1 minute: %v, %v", inRange, err)
	}
}

func TestExpiredLeaseIsTakenOver(t *testing.T) {
	s, ctx := prepared(t, database(t))
	s.Add(ctx, payment, []byte("one"))
	old, err := s.Claim(ctx, 300*time.Millisecond)
	if err != nil || old == nil {
		t.Fatalf("Claim = %+v, %v", old, err)
	}
	if e, _ := s.Claim(ctx, time.Minute); e != nil {
		t.Fatalf("claimed during the lease: %+v", e)
	}
	time.Sleep(500 * time.Millisecond)
	taker, err := s.Claim(ctx, time.Minute)
	if err != nil || taker == nil || taker.Lease == old.Lease {
		t.Fatalf("Claim after the lease = %+v, %v", taker, err)
	}
	old.Attempt, old.ValidStart = "0.0.5005@1796375500.1", time.Now()
	if err := s.SaveAttempt(ctx, old); !errors.Is(err, receipt.ErrLeaseLost) {
		t.Errorf("SaveAttempt by the old worker = %v", err)
	}
	old.Failures = 1
	if err := s.Release(ctx, old, time.Second); !errors.Is(err, receipt.ErrLeaseLost) {
		t.Errorf("Release by the old worker = %v", err)
	}
	if r := get(t, s, ctx, payment); r.attempt != nil || r.failures != 0 || r.lease == nil || *r.lease != taker.Lease {
		t.Errorf("row = %+v", r)
	}
	taker.Attempt, taker.ValidStart = "0.0.5005@1796375501.1", time.Now()
	if err := s.SaveAttempt(ctx, taker); err != nil {
		t.Errorf("SaveAttempt by the new worker = %v", err)
	}
}

func TestReleaseKeepsTheReceiptForRetry(t *testing.T) {
	s, ctx := prepared(t, database(t))
	now := time.Now()
	s.Add(ctx, payment, []byte("one"))
	e, _ := s.Claim(ctx, time.Minute)
	e.Attempt, e.ValidStart = "0.0.5005@1796375500.1", now
	if err := s.SaveAttempt(ctx, e); err != nil {
		t.Fatal(err)
	}
	e.Failures = 1
	if err := s.Release(ctx, e, time.Second); err != nil {
		t.Fatal(err)
	}
	if r := get(t, s, ctx, payment); r.lease != nil || r.failures != 1 || r.posted || r.due {
		t.Errorf("row = %+v", r)
	}
	if again, _ := s.Claim(ctx, time.Minute); again != nil {
		t.Fatalf("claimed before its backoff passed: %+v", again)
	}
	time.Sleep(1200 * time.Millisecond)
	again, err := s.Claim(ctx, time.Minute)
	if err != nil || again == nil || again.Attempt != e.Attempt || again.Failures != 1 || !again.ValidStart.Equal(now.Truncate(time.Microsecond)) {
		t.Fatalf("Claim after the backoff = %+v, %v", again, err)
	}
}

func TestClaimsAreExclusive(t *testing.T) {
	databaseURL := database(t)
	s, ctx := prepared(t, databaseURL)
	const n = 40
	for i := range n {
		s.Add(ctx, fmt.Sprintf("0.0.1001-1796375473-%09d", i), []byte("m"))
	}
	stores := []*Store{s}
	for range 3 {
		other, _ := open(t, databaseURL, "")
		stores = append(stores, other)
	}
	var mu sync.Mutex
	claimed := map[string]int{}
	var wg sync.WaitGroup
	for i := range 8 {
		wg.Add(1)
		go func() {
			defer wg.Done()
			st := stores[i%len(stores)]
			for {
				e, err := st.Claim(ctx, time.Minute)
				if err != nil {
					t.Error(err)
					return
				}
				if e == nil {
					return
				}
				mu.Lock()
				claimed[e.Payment]++
				mu.Unlock()
			}
		}()
	}
	wg.Wait()
	if len(claimed) != n {
		t.Errorf("claimed %d receipts, want %d", len(claimed), n)
	}
	for p, c := range claimed {
		if c != 1 {
			t.Errorf("%s claimed %d times", p, c)
		}
	}
}

type ledger struct {
	mu        sync.Mutex
	next      int
	submitErr error
	delay     time.Duration
	submits   map[string][]string
	posted    map[string]string
}

func newLedger() *ledger {
	return &ledger{submits: map[string][]string{}, posted: map[string]string{}}
}

func (l *ledger) NewAttempt() (string, time.Time) {
	l.mu.Lock()
	defer l.mu.Unlock()
	l.next++
	return fmt.Sprintf("0.0.5005@%d.%d", time.Now().Unix(), l.next), time.Now()
}

func (l *ledger) Submit(_ context.Context, id string, message []byte) (uint64, error) {
	time.Sleep(l.delay)
	l.mu.Lock()
	defer l.mu.Unlock()
	l.submits[string(message)] = append(l.submits[string(message)], id)
	if l.submitErr != nil {
		return 0, l.submitErr
	}
	if _, ok := l.posted[id]; !ok {
		l.posted[id] = string(message)
	}
	return uint64(len(l.posted)), nil
}

func (l *ledger) Lookup(_ context.Context, id string) (receipt.State, error) {
	l.mu.Lock()
	defer l.mu.Unlock()
	if _, ok := l.posted[id]; ok {
		return receipt.Posted, nil
	}
	return receipt.Unknown, nil
}

func (l *ledger) fail(err error) {
	l.mu.Lock()
	defer l.mu.Unlock()
	l.submitErr = err
}

func run(boxes ...*receipt.Outbox) func() {
	ctx, cancel := context.WithCancel(context.Background())
	var wg sync.WaitGroup
	for _, box := range boxes {
		wg.Add(1)
		go func() {
			defer wg.Done()
			box.Run(ctx)
		}()
	}
	return func() {
		cancel()
		wg.Wait()
	}
}

func waitFor(t *testing.T, what string, done func() bool) {
	t.Helper()
	deadline := time.Now().Add(20 * time.Second)
	for !done() {
		if time.Now().After(deadline) {
			t.Fatalf("timed out waiting for %s", what)
		}
		time.Sleep(20 * time.Millisecond)
	}
}

func TestOutboxPostsAndMarks(t *testing.T) {
	s, ctx := prepared(t, database(t))
	l := newLedger()
	box := receipt.New(s, l, slog.New(slog.DiscardHandler))
	stop := run(box)
	defer stop()
	if err := box.Add(payment, []byte("one")); err != nil {
		t.Fatal(err)
	}
	waitFor(t, "the receipt to be posted", func() bool { n, _ := s.Pending(ctx); return n == 0 })
	stop()
	r := get(t, s, ctx, payment)
	if !r.posted || r.attempt == nil || r.topicSeq == nil || *r.topicSeq != 1 {
		t.Errorf("row = %+v", r)
	}
	if got := l.submits["one"]; len(got) != 1 || got[0] != *r.attempt {
		t.Errorf("submits = %v", got)
	}
	if box.Health() != nil {
		t.Errorf("Health = %v", box.Health())
	}
}

func TestTwoGatewaysNeverPostTheSameReceipt(t *testing.T) {
	databaseURL := database(t)
	a, ctx := prepared(t, databaseURL)
	b, _ := open(t, databaseURL, "")
	l := newLedger()
	l.delay = 5 * time.Millisecond
	boxA := receipt.New(a, l, slog.New(slog.DiscardHandler))
	boxB := receipt.New(b, l, slog.New(slog.DiscardHandler))
	const n = 30
	for i := range n {
		box := boxA
		if i%2 == 1 {
			box = boxB
		}
		if err := box.Add(fmt.Sprintf("0.0.1001-1796375473-%09d", i), []byte(fmt.Sprint("receipt ", i))); err != nil {
			t.Fatal(err)
		}
	}
	stop := run(boxA, boxB, receipt.New(a, l, slog.New(slog.DiscardHandler)), receipt.New(b, l, slog.New(slog.DiscardHandler)))
	waitFor(t, "every receipt to be posted", func() bool { n, _ := a.Pending(ctx); return n == 0 })
	stop()
	l.mu.Lock()
	defer l.mu.Unlock()
	if len(l.submits) != n || len(l.posted) != n {
		t.Errorf("%d receipts submitted, %d posted, want %d", len(l.submits), len(l.posted), n)
	}
	for m, ids := range l.submits {
		if len(ids) != 1 {
			t.Errorf("%s submitted %d times: %v", m, len(ids), ids)
		}
	}
}

func TestFailedPostIsKeptForRetry(t *testing.T) {
	s, ctx := prepared(t, database(t))
	l := newLedger()
	l.fail(errors.New("node unreachable"))
	box := receipt.New(s, l, slog.New(slog.DiscardHandler))
	stop := run(box)
	box.Add(payment, []byte("one"))
	waitFor(t, "a failed try", func() bool { return get(t, s, ctx, payment).failures >= 1 })
	stop()
	r := get(t, s, ctx, payment)
	if r.posted || r.attempt == nil || r.lease != nil || r.due {
		t.Fatalf("row after a failed post = %+v", r)
	}
	attempt := *r.attempt

	l.fail(nil)
	box = receipt.New(s, l, slog.New(slog.DiscardHandler))
	stop = run(box)
	defer stop()
	waitFor(t, "the retry", func() bool { return get(t, s, ctx, payment).posted })
	l.mu.Lock()
	defer l.mu.Unlock()
	if ids := l.submits["one"]; len(ids) < 2 || slices.ContainsFunc(ids, func(id string) bool { return id != attempt }) || len(l.posted) != 1 {
		t.Errorf("submits = %v, posted = %v, want every try under %s", ids, l.posted, attempt)
	}
}

func TestImport(t *testing.T) {
	databaseURL := database(t)
	dir := t.TempDir()
	validStart := time.Unix(1796375400, 0).UTC()
	refused := "0.0.1001-1796375475-000000001.json"
	unreadable := "0.0.1001-1796375476-000000001.json"
	if os.Getuid() == 0 {
		t.Skip("root reads a file without permissions")
	}
	files := map[string]string{
		payment + ".json":  `{"payment":"` + payment + `","message":"one","attempt":"0.0.5005@1796375400.1","valid_start":"` + validStart.Format(time.RFC3339) + `"}`,
		payment2 + ".json": `{"payment":"` + payment2 + `","message":"two"}`,
		refused:            `{"payment":"other","message":"m"}`,
		unreadable:         `{"payment":"0.0.1001-1796375476-000000001","message":"m"}`,
		"notes.txt":        "x",
	}
	for name, content := range files {
		mode := os.FileMode(0o600)
		if name == unreadable {
			mode = 0
		}
		if err := os.WriteFile(filepath.Join(dir, name), []byte(content), mode); err != nil {
			t.Fatal(err)
		}
	}
	s, logs := open(t, databaseURL, dir)
	ctx, cancel := context.WithTimeout(context.Background(), 60*time.Second)
	defer cancel()
	if err := s.Prepare(ctx); err != nil {
		t.Fatal(err)
	}
	if err := s.Import(ctx); err != nil {
		t.Fatalf("Import with an unreadable and a bad file = %v", err)
	}
	one, two := get(t, s, ctx, payment), get(t, s, ctx, payment2)
	if one.message != "one" || !one.imported || one.attempt == nil || *one.attempt != "0.0.5005@1796375400.1" || !one.validStart.Equal(validStart) {
		t.Errorf("imported %+v", one)
	}
	if two.message != "two" || !two.imported || two.attempt != nil || two.validStart != nil {
		t.Errorf("imported %+v", two)
	}
	if n, _ := s.Pending(ctx); n != 2 {
		t.Errorf("Pending = %d", n)
	}
	if !strings.Contains(logs.String(), `"imported":2`) || !strings.Contains(logs.String(), refused) ||
		!strings.Contains(logs.String(), `"file":"`+unreadable+`"`) || !strings.Contains(logs.String(), "permission denied") {
		t.Errorf("log = %s", logs)
	}
	left, _ := os.ReadDir(dir)
	if len(left) != len(files) {
		t.Errorf("the import changed the folder: %v", left)
	}

	e, _ := s.Claim(ctx, time.Minute)
	if err := s.Posted(ctx, e, 7); err != nil {
		t.Fatal(err)
	}
	again, logs := open(t, databaseURL, dir)
	if err := again.Prepare(ctx); err != nil {
		t.Fatal(err)
	}
	if err := again.Import(ctx); err != nil {
		t.Fatal(err)
	}
	if n, _ := again.Pending(ctx); n != 1 {
		t.Errorf("Pending after a second import = %d", n)
	}
	if r := get(t, s, ctx, e.Payment); !r.posted {
		t.Errorf("a posted receipt was imported again: %+v", r)
	}
	var rows int
	s.pool.QueryRow(ctx, `SELECT count(*) FROM receipts`).Scan(&rows)
	if rows != 2 || !strings.Contains(logs.String(), `"imported":0`) {
		t.Errorf("rows = %d, log = %s", rows, logs)
	}
}

func TestImportKeepsWhatIsQueued(t *testing.T) {
	databaseURL := database(t)
	dir := t.TempDir()
	os.WriteFile(filepath.Join(dir, payment+".json"), []byte(`{"payment":"`+payment+`","message":"from the file"}`), 0o600)
	s, ctx := prepared(t, databaseURL)
	s.Add(ctx, payment, []byte("from the database"))
	withDir, _ := open(t, databaseURL, dir)
	if err := withDir.Prepare(ctx); err != nil {
		t.Fatal(err)
	}
	if err := withDir.Import(ctx); err != nil {
		t.Fatal(err)
	}
	if r := get(t, s, ctx, payment); r.message != "from the database" || r.imported {
		t.Errorf("row = %+v", r)
	}
}
