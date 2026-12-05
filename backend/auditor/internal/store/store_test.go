package store

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"slices"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/pressly/goose/v3/lock"

	"github.com/zelenevn/probono/backend/auditor/internal/fake"
	"github.com/zelenevn/probono/backend/auditor/rating"
	"github.com/zelenevn/probono/packages/shared"
)

const (
	honest        = "honest.providers.probono.eth"
	honestAccount = "0.0.2001"
	cheat         = "cheat.providers.probono.eth"
	cheatAccount  = "0.0.2002"
	answer        = "Paris is the capital of France."
	otherModel    = "cdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcd"
	stranger      = "0.0.6666"
	lease         = time.Minute
)

var accounts = map[string]string{honest: honestAccount, cheat: cheatAccount}

// open returns a migrated store in a schema of its own, with the two
// providers registered. The test is skipped without a database.
func open(t *testing.T) (*Store, context.Context) {
	t.Helper()
	databaseURL := fake.Database(t)
	ctx, cancel := context.WithTimeout(context.Background(), 60*time.Second)
	t.Cleanup(cancel)
	s, err := Connect(ctx, databaseURL)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(s.Close)
	if _, err := s.Migrate(ctx); err != nil {
		t.Fatal(err)
	}
	if err := s.SyncProviders(ctx, accounts); err != nil {
		t.Fatal(err)
	}
	return s, ctx
}

// audit builds the audit of call n to a provider, as acceptance would.
func audit(t *testing.T, n int, provider, modelHash string) NewAudit {
	t.Helper()
	c := fake.NewCall(t, n, provider, accounts[provider], answer)
	c.Receipt.ModelHash = modelHash
	raw, err := json.Marshal(c.Request)
	if err != nil {
		t.Fatal(err)
	}
	request, err := shared.CanonicalRequestJSON(raw)
	if err != nil {
		t.Fatal(err)
	}
	receipt, err := shared.EncodeMessage(c.Receipt)
	if err != nil {
		t.Fatal(err)
	}
	return NewAudit{
		TxID: c.TxID, Provider: provider, Payee: c.Payee, GrantID: "grant-bf5599b2d4d33f01", Model: fake.Model, ModelHash: modelHash,
		Request: []byte(request), Response: []byte(c.Response), Receipt: receipt, ResHash: c.Receipt.ResHash,
	}
}

// accept stores the audit of call n and returns it.
func accept(t *testing.T, s *Store, ctx context.Context, n int, provider, modelHash string) NewAudit {
	t.Helper()
	a := audit(t, n, provider, modelHash)
	created, err := s.AddAudit(ctx, a)
	if err != nil || !created {
		t.Fatalf("AddAudit(%d) = %v, %v", n, created, err)
	}
	return a
}

// The facts of a run that agrees with the receipt, and of two that do not.
func passing(a NewAudit) []RunFact { return []RunFact{{ResHash: a.ResHash, Similarity: 1000}} }

func failing() []RunFact {
	return []RunFact{
		{ResHash: shared.ResHash("another answer"), Similarity: 400},
		{ResHash: shared.ResHash("yet another answer"), Similarity: 650},
	}
}

// report claims the audit's job as the worker and stores the runs.
func report(t *testing.T, s *Store, ctx context.Context, worker string, a NewAudit, runs []RunFact) {
	t.Helper()
	job, err := s.Claim(ctx, worker, []string{a.ModelHash}, lease)
	if err != nil || job == nil {
		t.Fatalf("Claim = %v, %v", job, err)
	}
	if job.TxID != a.TxID {
		t.Fatalf("claimed %s, want %s: report the audits oldest first, or claim by hand", job.TxID, a.TxID)
	}
	if stored, err := s.StoreResult(ctx, worker, job.AuditID, runs, "word-levenshtein"); err != nil || !stored {
		t.Fatalf("StoreResult = %v, %v", stored, err)
	}
}

// settleAll settles every waiting result in order, as the settle loop does.
func settleAll(t *testing.T, s *Store, ctx context.Context, actions ...string) []Settlement {
	t.Helper()
	ids, err := s.Unsettled(ctx, 100)
	if err != nil {
		t.Fatal(err)
	}
	var out []Settlement
	for _, id := range ids {
		settled, err := s.Settle(ctx, id, actions)
		if err != nil {
			t.Fatal(err)
		}
		out = append(out, settled)
	}
	return out
}

func provider(t *testing.T, s *Store, ctx context.Context, name string) Provider {
	t.Helper()
	p, ok, err := s.Provider(ctx, name)
	if err != nil || !ok {
		t.Fatalf("Provider(%s) = %v, %v", name, ok, err)
	}
	return p
}

func stored(t *testing.T, s *Store, ctx context.Context, txID string) Audit {
	t.Helper()
	a, ok, err := s.Audit(ctx, txID)
	if err != nil || !ok {
		t.Fatalf("Audit(%s) = %v, %v", txID, ok, err)
	}
	return a
}

// messages lists the outbox as "type txId-or-provider verdict", in order.
func messages(t *testing.T, s *Store, ctx context.Context) []string {
	t.Helper()
	rows, err := s.Outbox(ctx)
	if err != nil {
		t.Fatal(err)
	}
	var out []string
	for _, row := range rows {
		message, err := shared.DecodeMessage(row.Message)
		if err != nil {
			t.Fatalf("outbox row %d is not a canonical message: %v", row.ID, err)
		}
		switch m := message.(type) {
		case shared.AuditResult:
			if row.Key != ResultKey(m.TxID) {
				t.Errorf("row %d has key %s", row.ID, row.Key)
			}
			out = append(out, "audit.result "+m.TxID+" "+m.Verdict)
		case shared.ProviderDelisted:
			if row.Key != DelistedKey(m.Provider) {
				t.Errorf("row %d has key %s", row.ID, row.Key)
			}
			out = append(out, "provider.delisted "+m.Provider)
		}
	}
	return out
}

func count(t *testing.T, s *Store, ctx context.Context, query string, args ...any) int {
	t.Helper()
	var n int
	if err := s.pool.QueryRow(ctx, query, args...).Scan(&n); err != nil {
		t.Fatal(err)
	}
	return n
}

func TestMigrateAndSchemaVersion(t *testing.T) {
	s, ctx := open(t)
	if version, err := s.Version(ctx); err != nil || version != SchemaVersion {
		t.Errorf("Version = %d, %v; want %d", version, err, SchemaVersion)
	}
	// SchemaVersion is the newest migration's number.
	files, err := fs.Glob(migrations, "migrations/*.sql")
	if err != nil || len(files) == 0 {
		t.Fatal(files, err)
	}
	slices.Sort(files)
	newest, err := strconv.Atoi(strings.SplitN(strings.TrimPrefix(files[len(files)-1], "migrations/"), "_", 2)[0])
	if err != nil || newest != SchemaVersion {
		t.Errorf("the newest migration is %s, SchemaVersion is %d", files[len(files)-1], SchemaVersion)
	}
	if applied, err := s.Migrate(ctx); err != nil || len(applied) != 0 {
		t.Errorf("a second Migrate applied %v, %v", applied, err)
	}
	if err := s.WaitForSchema(ctx, 0); err != nil {
		t.Errorf("WaitForSchema on a migrated database: %v", err)
	}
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

// A worker does not migrate: on a database no auditor has prepared it fails
// clearly, and so it does on one that is ahead of it.
func TestWorkerWaitsForTheSchema(t *testing.T) {
	databaseURL := fake.Database(t)
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	s, err := Connect(ctx, databaseURL)
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()
	if version, err := s.Version(ctx); err != nil || version != 0 {
		t.Errorf("Version of an empty schema = %d, %v", version, err)
	}
	if err := s.WaitForSchema(ctx, 0); !errors.Is(err, ErrSchema) || !strings.Contains(err.Error(), "start the auditor") {
		t.Errorf("WaitForSchema on an empty schema: %v", err)
	}
	if n := count(t, s, ctx, `SELECT count(*) FROM information_schema.tables WHERE table_schema = current_schema()`); n != 0 {
		t.Errorf("the wait created %d tables", n)
	}

	// The auditor migrates while the worker waits.
	done := make(chan error, 1)
	go func() { done <- s.WaitForSchema(ctx, 20*time.Second) }()
	if _, err := s.Migrate(ctx); err != nil {
		t.Fatal(err)
	}
	if err := <-done; err != nil {
		t.Errorf("WaitForSchema while the auditor migrates: %v", err)
	}

	if _, err := s.pool.Exec(ctx, `INSERT INTO goose_db_version (version_id, is_applied) VALUES ($1, TRUE)`, SchemaVersion+1); err != nil {
		t.Fatal(err)
	}
	if err := s.WaitForSchema(ctx, time.Minute); !errors.Is(err, ErrSchema) || !strings.Contains(err.Error(), "update it") {
		t.Errorf("WaitForSchema on a newer schema: %v", err)
	}
}

func TestBind(t *testing.T) {
	s, ctx := open(t)
	if err := s.Bind(ctx, "hedera:testnet", fake.Auditor, fake.Topic); err != nil {
		t.Fatal(err)
	}
	if err := s.Bind(ctx, "hedera:testnet", fake.Auditor, fake.Topic); err != nil {
		t.Errorf("the same binding again: %v", err)
	}
	for name, b := range map[string][3]string{
		"another topic":   {"hedera:testnet", fake.Auditor, "0.0.11726414"},
		"another account": {"hedera:testnet", "0.0.5006", fake.Topic},
		"another network": {"hedera:mainnet", fake.Auditor, fake.Topic},
	} {
		if err := s.Bind(ctx, b[0], b[1], b[2]); !errors.Is(err, ErrBinding) {
			t.Errorf("%s: %v", name, err)
		}
	}
}

func TestOnlyOneAuditor(t *testing.T) {
	s, ctx := open(t)
	lock, err := s.LockAuditor(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if err := lock.Held(ctx); err != nil {
		t.Errorf("Held: %v", err)
	}
	// The same pool is another session: the lock is the connection's.
	if _, err := s.LockAuditor(ctx); !errors.Is(err, ErrLocked) {
		t.Errorf("a second lock: %v", err)
	}
	lock.Release()
	lock.Release()
	if err := lock.Held(ctx); err == nil {
		t.Error("a released lock is held")
	}
	second, err := s.LockAuditor(ctx)
	if err != nil {
		t.Fatalf("a lock after the first was released: %v", err)
	}
	defer second.Release()

	// Another schema of the same database is another auditor's.
	other, otherCtx := open(t)
	otherLock, err := other.LockAuditor(otherCtx)
	if err != nil {
		t.Fatalf("a lock on another schema: %v", err)
	}
	otherLock.Release()
}

func TestAuditAndJobAreOneWrite(t *testing.T) {
	s, ctx := open(t)
	a := accept(t, s, ctx, 1, honest, fake.ModelHash)
	got := stored(t, s, ctx, a.TxID)
	if got.State != Accepted || got.Provider != honest || got.Model != fake.Model || got.ModelHash != fake.ModelHash ||
		got.GrantID != "grant-bf5599b2d4d33f01" || got.Verdict != "" || got.Similarity != nil || got.Runs != nil || got.AcceptedAt.IsZero() {
		t.Errorf("audit = %+v", got)
	}
	if n := count(t, s, ctx, `SELECT count(*) FROM jobs j JOIN audits a ON a.id = j.audit_id WHERE a.tx_id = $1 AND j.state = 'ready'`, a.TxID); n != 1 {
		t.Errorf("%d ready jobs for the audit", n)
	}

	// Again: the same audit, nothing new.
	if created, err := s.AddAudit(ctx, a); err != nil || created {
		t.Errorf("a second AddAudit = %v, %v", created, err)
	}
	if n := count(t, s, ctx, `SELECT count(*) FROM audits`) + count(t, s, ctx, `SELECT count(*) FROM jobs`); n != 2 {
		t.Errorf("%d audit and job rows, want 2", n)
	}

	// A job cannot be written without its audit's provider: the whole write
	// fails and leaves no audit behind.
	orphan := audit(t, 2, "unknown.providers.probono.eth", fake.ModelHash)
	if _, err := s.AddAudit(ctx, orphan); err == nil {
		t.Error("an audit of a provider without a row was stored")
	}
	if _, ok, _ := s.Audit(ctx, orphan.TxID); ok {
		t.Error("a failed AddAudit left an audit")
	}

	if _, found, err := s.Audit(ctx, "0.0.1-1-000000001"); err != nil || found {
		t.Errorf("an unknown audit = %v, %v", found, err)
	}
}

func TestTwoWorkersNeverGetOneJob(t *testing.T) {
	s, ctx := open(t)
	const jobs = 40
	for n := 1; n <= jobs; n++ {
		accept(t, s, ctx, n, honest, fake.ModelHash)
	}
	var mu sync.Mutex
	claimed := make(map[string][]string) // tx ID -> the workers that got it
	var wg sync.WaitGroup
	for _, worker := range []string{"w1", "w2", "w3"} {
		wg.Go(func() {
			for {
				job, err := s.Claim(ctx, worker, []string{fake.ModelHash}, lease)
				if err != nil {
					t.Error(err)
					return
				}
				if job == nil {
					return
				}
				mu.Lock()
				claimed[job.TxID] = append(claimed[job.TxID], worker)
				mu.Unlock()
			}
		})
	}
	wg.Wait()
	if len(claimed) != jobs {
		t.Errorf("%d jobs were claimed, want %d", len(claimed), jobs)
	}
	for txID, workers := range claimed {
		if len(workers) != 1 {
			t.Errorf("%s was claimed by %v", txID, workers)
		}
	}
}

func TestAWorkerGetsItsModelsJobsOldestFirst(t *testing.T) {
	s, ctx := open(t)
	first := accept(t, s, ctx, 1, honest, fake.ModelHash)
	other := accept(t, s, ctx, 2, honest, otherModel)
	third := accept(t, s, ctx, 3, cheat, fake.ModelHash)

	// The worker of the other model gets its one job and nothing else.
	job, err := s.Claim(ctx, "other", []string{otherModel}, lease)
	if err != nil || job == nil || job.TxID != other.TxID || job.ModelHash != otherModel {
		t.Fatalf("Claim for the other model = %+v, %v", job, err)
	}
	if string(job.Request) != string(other.Request) || string(job.Response) != answer || job.ResHash != other.ResHash || job.Attempts != 0 {
		t.Errorf("job = %+v", job)
	}
	if job, err := s.Claim(ctx, "other", []string{otherModel}, lease); err != nil || job != nil {
		t.Errorf("a second claim for the other model = %+v, %v", job, err)
	}
	// A worker without models gets nothing.
	if job, err := s.Claim(ctx, "idle", nil, lease); err != nil || job != nil {
		t.Errorf("a claim for no model = %+v, %v", job, err)
	}
	// Oldest accepted first.
	for _, want := range []NewAudit{first, third} {
		job, err := s.Claim(ctx, "main", []string{fake.ModelHash, otherModel}, lease)
		if err != nil || job == nil || job.TxID != want.TxID {
			t.Fatalf("Claim = %+v, %v; want %s", job, err, want.TxID)
		}
	}
	if got := stored(t, s, ctx, first.TxID); got.State != Running || got.Worker != "main" {
		t.Errorf("a claimed audit = %+v", got)
	}
}

func TestExpiredLeaseLetsAnotherWorkerTakeTheJob(t *testing.T) {
	s, ctx := open(t)
	a := accept(t, s, ctx, 1, honest, fake.ModelHash)
	hashes := []string{fake.ModelHash}

	job, err := s.Claim(ctx, "slow", hashes, 300*time.Millisecond)
	if err != nil || job == nil {
		t.Fatal(job, err)
	}
	if other, err := s.Claim(ctx, "fast", hashes, lease); err != nil || other != nil {
		t.Fatalf("a claim under a live lease = %+v, %v", other, err)
	}
	// Extending keeps it.
	time.Sleep(200 * time.Millisecond)
	if held, err := s.Extend(ctx, "slow", job.AuditID, 300*time.Millisecond); err != nil || !held {
		t.Fatalf("Extend = %v, %v", held, err)
	}
	time.Sleep(200 * time.Millisecond)
	if other, err := s.Claim(ctx, "fast", hashes, lease); err != nil || other != nil {
		t.Fatalf("a claim under an extended lease = %+v, %v", other, err)
	}

	// The lease runs out: the audit waits again and the other worker gets it.
	time.Sleep(350 * time.Millisecond)
	if got := stored(t, s, ctx, a.TxID); got.State != Accepted || got.Worker != "" {
		t.Errorf("an audit whose lease ran out = %+v", got)
	}
	taken, err := s.Claim(ctx, "fast", hashes, lease)
	if err != nil || taken == nil || taken.AuditID != job.AuditID {
		t.Fatalf("a claim after the lease ran out = %+v, %v", taken, err)
	}

	// Whatever the first worker does now is dropped.
	if stored, err := s.StoreResult(ctx, "slow", job.AuditID, passing(a), "m"); err != nil || stored {
		t.Errorf("the late result: stored %v, %v", stored, err)
	}
	if held, err := s.Extend(ctx, "slow", job.AuditID, lease); err != nil || held {
		t.Errorf("the late Extend = %v, %v", held, err)
	}
	if held, err := s.Release(ctx, "slow", job.AuditID, "late", time.Second); err != nil || held {
		t.Errorf("the late Release = %v, %v", held, err)
	}
	if err := s.Abandon(ctx, "slow", job.AuditID); err != nil {
		t.Error(err)
	}
	if n := count(t, s, ctx, `SELECT count(*) FROM results`); n != 0 {
		t.Errorf("%d results after a dropped one", n)
	}
	if got := stored(t, s, ctx, a.TxID); got.State != Running || got.Worker != "fast" || got.Attempts != 0 {
		t.Errorf("the audit after the late worker = %+v", got)
	}

	// The worker that holds the lease stores its result, once.
	if stored, err := s.StoreResult(ctx, "fast", job.AuditID, failing(), "m"); err != nil || !stored {
		t.Fatalf("the holder's result: stored %v, %v", stored, err)
	}
	if stored, err := s.StoreResult(ctx, "fast", job.AuditID, failing(), "m"); err != nil || stored {
		t.Errorf("the holder's second result: stored %v, %v", stored, err)
	}
	if n := count(t, s, ctx, `SELECT count(*) FROM results`); n != 1 {
		t.Errorf("%d results, want 1", n)
	}
	if job, err := s.Claim(ctx, "slow", hashes, lease); err != nil || job != nil {
		t.Errorf("a done job was claimed: %+v, %v", job, err)
	}
}

func TestAReferenceFailureBacksOffAndGivesNoVerdict(t *testing.T) {
	s, ctx := open(t)
	a := accept(t, s, ctx, 1, honest, fake.ModelHash)
	hashes := []string{fake.ModelHash}

	job, err := s.Claim(ctx, "w1", hashes, lease)
	if err != nil || job == nil {
		t.Fatal(job, err)
	}
	if held, err := s.Release(ctx, "w1", job.AuditID, "reference: HTTP 500", 400*time.Millisecond); err != nil || !held {
		t.Fatalf("Release = %v, %v", held, err)
	}
	// Not due yet, for any worker.
	if job, err := s.Claim(ctx, "w2", hashes, lease); err != nil || job != nil {
		t.Errorf("a claim during the backoff = %+v, %v", job, err)
	}
	got := stored(t, s, ctx, a.TxID)
	if got.State != Accepted || got.Verdict != "" || got.Attempts != 1 || got.LastError != "reference: HTTP 500" || got.Worker != "" {
		t.Errorf("the audit after a failed try = %+v", got)
	}
	// No verdict, no score, no message.
	if ids, err := s.Unsettled(ctx, 10); err != nil || len(ids) != 0 {
		t.Errorf("results after a failed try: %v, %v", ids, err)
	}
	if got := messages(t, s, ctx); len(got) != 0 {
		t.Errorf("outbox = %v", got)
	}
	if p := provider(t, s, ctx, honest); p.Score != rating.Start || p.Passes != 0 || p.Fails != 0 {
		t.Errorf("provider = %+v", p)
	}

	time.Sleep(450 * time.Millisecond)
	job, err = s.Claim(ctx, "w2", hashes, lease)
	if err != nil || job == nil || job.Attempts != 1 {
		t.Fatalf("a claim after the backoff = %+v, %v", job, err)
	}
	// A worker that stops gives the job back at once, without an attempt.
	if err := s.Abandon(ctx, "w2", job.AuditID); err != nil {
		t.Fatal(err)
	}
	job, err = s.Claim(ctx, "w1", hashes, lease)
	if err != nil || job == nil || job.Attempts != 1 {
		t.Fatalf("a claim after an abandoned try = %+v, %v", job, err)
	}
}

func TestStoreResultRefusesWhatIsNotFacts(t *testing.T) {
	s, ctx := open(t)
	a := accept(t, s, ctx, 1, honest, fake.ModelHash)
	job, _ := s.Claim(ctx, "w1", []string{a.ModelHash}, lease)
	for name, runs := range map[string][]RunFact{
		"no run":               nil,
		"three runs":           {failing()[0], failing()[1], failing()[0]},
		"a hash that is not":   {{ResHash: "pass", Similarity: 1000}},
		"a similarity of 1001": {{ResHash: a.ResHash, Similarity: 1001}},
	} {
		if stored, err := s.StoreResult(ctx, "w1", job.AuditID, runs, "m"); err == nil || stored {
			t.Errorf("%s: stored %v, %v", name, stored, err)
		}
	}
	if n := count(t, s, ctx, `SELECT count(*) FROM results`); n != 0 {
		t.Errorf("%d results", n)
	}
}

func TestSettle(t *testing.T) {
	s, ctx := open(t)
	pass := accept(t, s, ctx, 1, honest, fake.ModelHash)
	fail := accept(t, s, ctx, 2, honest, fake.ModelHash)
	// A second run that agrees after a first that does not is a pass.
	second := accept(t, s, ctx, 3, cheat, fake.ModelHash)
	report(t, s, ctx, "w1", pass, passing(pass))
	report(t, s, ctx, "w1", fail, failing())
	report(t, s, ctx, "w1", second, []RunFact{{ResHash: shared.ResHash("no"), Similarity: 0}, {ResHash: second.ResHash, Similarity: 1000}})
	if got := stored(t, s, ctx, pass.TxID); got.State != Running || got.Verdict != "" {
		t.Errorf("an audit whose result waits = %+v", got)
	}

	got := settleAll(t, s, ctx)
	want := []Settlement{
		{TxID: pass.TxID, Provider: honest, Verdict: "pass", Similarity: 1000, Score: 61},
		{TxID: fail.TxID, Provider: honest, Verdict: "fail", Similarity: 650, Score: 41},
		{TxID: second.TxID, Provider: cheat, Verdict: "pass", Similarity: 1000, Score: 61},
	}
	if !slices.Equal(got, want) {
		t.Errorf("settled %+v\nwant    %+v", got, want)
	}
	if p := provider(t, s, ctx, honest); p.Score != 41 || p.Passes != 1 || p.Fails != 1 || p.Delisted {
		t.Errorf("honest = %+v", p)
	}
	wantMessages := []string{
		"audit.result " + pass.TxID + " pass",
		"audit.result " + fail.TxID + " fail",
		"audit.result " + second.TxID + " pass",
	}
	if got := messages(t, s, ctx); !slices.Equal(got, wantMessages) {
		t.Errorf("outbox = %v", got)
	}
	rows, _ := s.Outbox(ctx)
	wantBytes := `{"method":"rerun-seed-match","provider":"` + honest + `","txId":"` + pass.TxID + `","type":"audit.result","v":1,"verdict":"pass"}`
	if string(rows[0].Message) != wantBytes || rows[0].Posted || rows[0].Imported {
		t.Errorf("outbox row = %s, %+v", rows[0].Message, rows[0])
	}

	a := stored(t, s, ctx, fail.TxID)
	wantRuns := []Run{
		{Match: false, Similarity: 400, ResHash: failing()[0].ResHash},
		{Match: false, Similarity: 650, ResHash: failing()[1].ResHash},
	}
	if a.State != Settled || a.Verdict != "fail" || a.Similarity == nil || *a.Similarity != 650 || a.Metric != "word-levenshtein" ||
		!slices.Equal(a.Runs, wantRuns) || a.SettledAt == nil || a.TopicSequence != nil {
		t.Errorf("the settled audit = %+v", a)
	}
	if a := stored(t, s, ctx, second.TxID); !slices.Equal(a.Runs, []Run{{false, 0, shared.ResHash("no")}, {true, 1000, second.ResHash}}) {
		t.Errorf("runs = %+v", a.Runs)
	}
	if ids, _ := s.Unsettled(ctx, 10); len(ids) != 0 {
		t.Errorf("results still waiting: %v", ids)
	}
}

func TestADuplicateResultChangesNothing(t *testing.T) {
	s, ctx := open(t)
	a := accept(t, s, ctx, 1, honest, fake.ModelHash)
	report(t, s, ctx, "w1", a, passing(a))
	ids, _ := s.Unsettled(ctx, 10)
	settleAll(t, s, ctx)

	// The same job ran on a second worker, which says the opposite.
	facts, _ := json.Marshal(failing())
	var duplicate int64
	if err := s.pool.QueryRow(ctx,
		`INSERT INTO results (audit_id, worker, runs, metric) SELECT id, 'w2', $2, 'm' FROM audits WHERE tx_id = $1 RETURNING id`,
		a.TxID, facts).Scan(&duplicate); err != nil {
		t.Fatal(err)
	}
	got := settleAll(t, s, ctx)
	if len(got) != 1 || !got[0].Ignored || got[0].TxID != a.TxID || got[0].Verdict != "pass" {
		t.Errorf("the duplicate settled as %+v", got)
	}
	// And settling a settled result again does nothing either.
	for _, id := range append(ids, duplicate) {
		if again, err := s.Settle(ctx, id, nil); err != nil || !again.Ignored {
			t.Errorf("Settle(%d) again = %+v, %v", id, again, err)
		}
	}
	if p := provider(t, s, ctx, honest); p.Score != 61 || p.Passes != 1 || p.Fails != 0 {
		t.Errorf("provider = %+v", p)
	}
	if got := messages(t, s, ctx); !slices.Equal(got, []string{"audit.result " + a.TxID + " pass"}) {
		t.Errorf("outbox = %v", got)
	}
	if got := stored(t, s, ctx, a.TxID); got.Verdict != "pass" || *got.Similarity != 1000 {
		t.Errorf("audit = %+v", got)
	}
	if n := count(t, s, ctx, `SELECT count(*) FROM results WHERE outcome = 'ignored'`); n != 1 {
		t.Errorf("%d ignored results, want 1", n)
	}
}

func TestSettleIsAllOrNothing(t *testing.T) {
	for _, step := range []string{"after outbox", "after score", "after audit"} {
		t.Run(step, func(t *testing.T) {
			s, ctx := open(t)
			// The second fail: the settle that also delists.
			first := accept(t, s, ctx, 1, cheat, fake.ModelHash)
			second := accept(t, s, ctx, 2, cheat, fake.ModelHash)
			report(t, s, ctx, "w1", first, failing())
			settleAll(t, s, ctx, "names-file")
			report(t, s, ctx, "w1", second, failing())
			ids, _ := s.Unsettled(ctx, 10)
			if len(ids) != 1 {
				t.Fatal(ids)
			}

			boom := errors.New("the connection dropped")
			reached := false
			s.failpoint = func(at string) error {
				if at == step {
					reached = true
					return boom
				}
				return nil
			}
			if _, err := s.Settle(ctx, ids[0], []string{"names-file"}); !errors.Is(err, boom) || !reached {
				t.Fatalf("Settle = %v, reached %v", err, reached)
			}
			// None of it is there.
			if a := stored(t, s, ctx, second.TxID); a.State != Running || a.Verdict != "" || a.Similarity != nil || a.Runs != nil {
				t.Errorf("audit = %+v", a)
			}
			if p := provider(t, s, ctx, cheat); p.Score != 40 || p.Fails != 1 || p.Delisted || p.Reason != "" {
				t.Errorf("provider = %+v", p)
			}
			if got := messages(t, s, ctx); !slices.Equal(got, []string{"audit.result " + first.TxID + " fail"}) {
				t.Errorf("outbox = %v", got)
			}
			if actions, _ := s.Actions(ctx, cheat); len(actions) != 0 {
				t.Errorf("actions = %+v", actions)
			}
			if again, _ := s.Unsettled(ctx, 10); !slices.Equal(again, ids) {
				t.Errorf("unsettled = %v, want %v", again, ids)
			}

			// The next pass does all of it.
			s.failpoint = nil
			settled := settleAll(t, s, ctx, "names-file")
			if len(settled) != 1 || settled[0].Verdict != "fail" || settled[0].Score != 20 || !settled[0].Delisted {
				t.Fatalf("settled = %+v", settled)
			}
			want := []string{
				"audit.result " + first.TxID + " fail",
				"audit.result " + second.TxID + " fail",
				"provider.delisted " + cheat,
			}
			if got := messages(t, s, ctx); !slices.Equal(got, want) {
				t.Errorf("outbox = %v", got)
			}
			if p := provider(t, s, ctx, cheat); p.Score != 20 || p.Fails != 2 || !p.Delisted {
				t.Errorf("provider = %+v", p)
			}
		})
	}
}

// Two workers finish out of the order the audits were accepted in. The
// score is the replay of the outbox, whose order is the order of settling.
func TestScoresFollowTheOutboxOrder(t *testing.T) {
	s, ctx := open(t)
	// From 99, where the cap makes the order matter: pass then fail gives
	// 80, fail then pass 81.
	if _, err := s.pool.Exec(ctx, `UPDATE providers SET score = 99, passes = 39 WHERE name = $1`, honest); err != nil {
		t.Fatal(err)
	}
	var audits []NewAudit
	for n := 1; n <= 4; n++ {
		audits = append(audits, accept(t, s, ctx, n, honest, fake.ModelHash))
	}
	// Accepted 1, 2, 3, 4. Worker a takes 1 and 3, worker b 2 and 4; the
	// results come in as 2 (pass), 4 (pass), 3 (fail), 1 (pass).
	jobs := make(map[string]*Job)
	for i, worker := range []string{"a", "b", "a2", "b2"} {
		job, err := s.Claim(ctx, worker, []string{fake.ModelHash}, lease)
		if err != nil || job == nil || job.TxID != audits[i].TxID {
			t.Fatalf("Claim = %+v, %v", job, err)
		}
		jobs[job.TxID] = job
	}
	workers := map[int]string{0: "a", 1: "b", 2: "a2", 3: "b2"}
	order := []int{1, 3, 2, 0}
	facts := map[int][]RunFact{0: passing(audits[0]), 1: passing(audits[1]), 2: failing(), 3: passing(audits[3])}
	for _, i := range order {
		if stored, err := s.StoreResult(ctx, workers[i], jobs[audits[i].TxID].AuditID, facts[i], "m"); err != nil || !stored {
			t.Fatal(stored, err)
		}
	}
	settleAll(t, s, ctx)

	want := []string{
		"audit.result " + audits[1].TxID + " pass", // 100
		"audit.result " + audits[3].TxID + " pass", // 100, capped
		"audit.result " + audits[2].TxID + " fail", // 80
		"audit.result " + audits[0].TxID + " pass", // 81
	}
	got := messages(t, s, ctx)
	if !slices.Equal(got, want) {
		t.Fatalf("outbox = %v\nwant     %v", got, want)
	}
	score := 99
	for _, line := range got {
		score = rating.Next(score, line[strings.LastIndex(line, " ")+1:])
	}
	if p := provider(t, s, ctx, honest); p.Score != score || p.Score != 81 || p.Passes != 42 || p.Fails != 1 {
		t.Errorf("provider = %+v, the outbox replays to %d", p, score)
	}
	// In acceptance order it would have been 100, 100, 80, 81 as well only
	// by luck; in the order pass, pass, pass, fail it is 80.
	if rating.Next(rating.Next(rating.Next(rating.Next(99, "pass"), "pass"), "fail"), "pass") == rating.Next(rating.Next(rating.Next(rating.Next(99, "pass"), "pass"), "pass"), "fail") {
		t.Error("the test's orders do not tell the scores apart")
	}
}

func TestTheSecondFailDelistsOnce(t *testing.T) {
	s, ctx := open(t)
	first := accept(t, s, ctx, 1, cheat, fake.ModelHash)
	second := accept(t, s, ctx, 2, cheat, fake.ModelHash)
	// Accepted before the delisting, settled after it.
	third := accept(t, s, ctx, 3, cheat, fake.ModelHash)
	bystander := accept(t, s, ctx, 4, honest, fake.ModelHash)

	report(t, s, ctx, "w1", first, failing())
	if got := settleAll(t, s, ctx, "names-file"); len(got) != 1 || got[0].Score != 40 || got[0].Delisted {
		t.Fatalf("the first fail = %+v", got)
	}
	if p := provider(t, s, ctx, cheat); p.Delisted {
		t.Error("delisted at 40")
	}
	report(t, s, ctx, "w1", second, failing())
	if got := settleAll(t, s, ctx, "names-file"); len(got) != 1 || got[0].Score != 20 || !got[0].Delisted {
		t.Fatalf("the second fail = %+v", got)
	}
	reason := "score 20 after failed audit " + second.TxID
	if p := provider(t, s, ctx, cheat); !p.Delisted || p.Reason != reason || p.Score != 20 || p.Fails != 2 {
		t.Errorf("provider = %+v", p)
	}
	actions, err := s.Actions(ctx, cheat)
	if err != nil || !slices.Equal(actions, []Action{{Provider: cheat, Action: "names-file", State: ActionPending}}) {
		t.Errorf("actions = %+v, %v", actions, err)
	}

	// A delisted provider gets no further audits.
	if _, err := s.AddAudit(ctx, audit(t, 5, cheat, fake.ModelHash)); !errors.Is(err, ErrDelisted) {
		t.Errorf("AddAudit for a delisted provider: %v", err)
	}
	// The audit accepted before still gets its verdict, and no second
	// provider.delisted.
	report(t, s, ctx, "w1", third, failing())
	report(t, s, ctx, "w1", bystander, passing(bystander))
	if got := settleAll(t, s, ctx, "names-file"); len(got) != 2 || got[0].Score != 0 || got[0].Delisted {
		t.Fatalf("the third fail = %+v", got)
	}
	want := []string{
		"audit.result " + first.TxID + " fail",
		"audit.result " + second.TxID + " fail",
		"provider.delisted " + cheat,
		"audit.result " + third.TxID + " fail",
		"audit.result " + bystander.TxID + " pass",
	}
	if got := messages(t, s, ctx); !slices.Equal(got, want) {
		t.Errorf("outbox = %v", got)
	}
	rows, _ := s.Outbox(ctx)
	wantBytes := `{"provider":"` + cheat + `","reason":"` + reason + `","type":"provider.delisted","v":1}`
	if string(rows[2].Message) != wantBytes || len(reason) > 120 {
		t.Errorf("provider.delisted = %s", rows[2].Message)
	}
	if p := provider(t, s, ctx, honest); p.Score != 61 || p.Delisted {
		t.Errorf("the honest provider = %+v", p)
	}
	if actions, _ := s.Actions(ctx, cheat); len(actions) != 1 {
		t.Errorf("actions = %+v", actions)
	}
}

func TestOutboxQueue(t *testing.T) {
	s, ctx := open(t)
	if head, err := s.OutboxHead(ctx); err != nil || head != nil {
		t.Fatalf("the head of an empty outbox = %+v, %v", head, err)
	}
	a := accept(t, s, ctx, 1, honest, fake.ModelHash)
	b := accept(t, s, ctx, 2, honest, fake.ModelHash)
	report(t, s, ctx, "w1", a, passing(a))
	report(t, s, ctx, "w1", b, passing(b))
	settleAll(t, s, ctx)

	head, err := s.OutboxHead(ctx)
	if err != nil || head == nil || head.Key != ResultKey(a.TxID) || head.Attempt != "" || !strings.Contains(string(head.Message), a.TxID) {
		t.Fatalf("head = %+v, %v", head, err)
	}
	validStart := time.Unix(1796400000, 0).UTC()
	if err := s.OutboxAttempt(ctx, head.ID, "0.0.5005@1796400000.1", validStart); err != nil {
		t.Fatal(err)
	}
	if err := s.OutboxFailed(ctx, head.ID); err != nil {
		t.Fatal(err)
	}
	again, _ := s.OutboxHead(ctx)
	if again.ID != head.ID || again.Attempt != "0.0.5005@1796400000.1" || !again.ValidStart.Equal(validStart) {
		t.Errorf("the head after an attempt = %+v", again)
	}
	if queued, posted, err := s.MessageState(ctx, head.Key); err != nil || !queued || posted {
		t.Errorf("MessageState = %v, %v, %v", queued, posted, err)
	}
	if got := stored(t, s, ctx, a.TxID); got.State != Settled || got.TopicSequence != nil {
		t.Errorf("audit = %+v", got)
	}

	if err := s.OutboxPosted(ctx, head.ID, 42); err != nil {
		t.Fatal(err)
	}
	if got := stored(t, s, ctx, a.TxID); got.State != Posted || got.TopicSequence == nil || *got.TopicSequence != 42 {
		t.Errorf("the posted audit = %+v", got)
	}
	// The next row is the head; posted without a known sequence number.
	next, _ := s.OutboxHead(ctx)
	if next == nil || next.Key != ResultKey(b.TxID) {
		t.Fatalf("the next head = %+v", next)
	}
	if err := s.OutboxPosted(ctx, next.ID, 0); err != nil {
		t.Fatal(err)
	}
	if got := stored(t, s, ctx, b.TxID); got.State != Posted || got.TopicSequence != nil {
		t.Errorf("an audit posted without a sequence number = %+v", got)
	}
	if head, _ := s.OutboxHead(ctx); head != nil {
		t.Errorf("head = %+v", head)
	}
	if st, err := s.Stats(ctx); err != nil || st.Unposted != 0 || st.Unsettled != 0 {
		t.Errorf("Stats = %+v, %v", st, err)
	}
	if queued, _, _ := s.MessageState(ctx, "audit.result:none"); queued {
		t.Error("an unknown key is queued")
	}
}

func TestDelistingActions(t *testing.T) {
	s, ctx := open(t)
	for n := 1; n <= 2; n++ {
		a := accept(t, s, ctx, n, cheat, fake.ModelHash)
		report(t, s, ctx, "w1", a, failing())
		settleAll(t, s, ctx, "ens", "names-file")
	}
	due, err := s.DueActions(ctx)
	if err != nil || len(due) != 2 || due[0].Action != "ens" || due[1].Action != "names-file" {
		t.Fatalf("due = %+v, %v", due, err)
	}
	if err := s.ActionSucceeded(ctx, cheat, "names-file"); err != nil {
		t.Fatal(err)
	}
	if err := s.ActionFailed(ctx, cheat, "ens", "resolver unreachable", 300*time.Millisecond); err != nil {
		t.Fatal(err)
	}
	if due, _ := s.DueActions(ctx); len(due) != 0 {
		t.Errorf("due during the backoff = %+v", due)
	}
	want := []Action{
		{Provider: cheat, Action: "ens", State: ActionFailed, Error: "resolver unreachable", Attempts: 1},
		{Provider: cheat, Action: "names-file", State: ActionDone},
	}
	if got, _ := s.Actions(ctx, cheat); !slices.Equal(got, want) {
		t.Errorf("actions = %+v", got)
	}
	time.Sleep(350 * time.Millisecond)
	if due, _ := s.DueActions(ctx); len(due) != 1 || due[0].Action != "ens" || due[0].Attempts != 1 {
		t.Errorf("due after the backoff = %+v", due)
	}
}

// An action that sends a transaction keeps its hash, and waits without a
// failure counted.
func TestDelistingActionTransaction(t *testing.T) {
	s, ctx := open(t)
	const hash = "0x1c0d5a1a8d0c8f0c2ee0c4e5f1f6b9a54be54b6b1d9a2e1a7a8a4d1f3b6c9d01"
	// Without the action's row there is nothing to save a transaction on.
	if err := s.SaveActionTx(ctx, cheat, "ens", hash); err == nil {
		t.Error("a transaction was saved on an action that does not exist")
	}
	if got, _, err := s.ActionTx(ctx, cheat, "ens"); err != nil || got != "" {
		t.Errorf("the transaction of no action = %q, %v", got, err)
	}
	for n := 1; n <= 2; n++ {
		a := accept(t, s, ctx, n, cheat, fake.ModelHash)
		report(t, s, ctx, "w1", a, failing())
		settleAll(t, s, ctx, "ens")
	}
	if got, _, err := s.ActionTx(ctx, cheat, "ens"); err != nil || got != "" {
		t.Errorf("the transaction of a new action = %q, %v", got, err)
	}
	if err := s.SaveActionTx(ctx, cheat, "ens", hash); err != nil {
		t.Fatal(err)
	}
	got, sentAt, err := s.ActionTx(ctx, cheat, "ens")
	if err != nil || got != hash || time.Since(sentAt) > time.Minute || time.Since(sentAt) < -time.Minute {
		t.Errorf("ActionTx = %q, %s, %v", got, sentAt, err)
	}

	if err := s.ActionWaiting(ctx, cheat, "ens", "transaction sent, not mined yet", 300*time.Millisecond); err != nil {
		t.Fatal(err)
	}
	if due, _ := s.DueActions(ctx); len(due) != 0 {
		t.Errorf("due during the wait = %+v", due)
	}
	want := []Action{{Provider: cheat, Action: "ens", State: ActionPending, Error: "transaction sent, not mined yet", TxHash: hash}}
	if got, _ := s.Actions(ctx, cheat); !slices.Equal(got, want) {
		t.Errorf("actions = %+v", got)
	}
	time.Sleep(350 * time.Millisecond)
	if due, _ := s.DueActions(ctx); len(due) != 1 || due[0].TxHash != hash || due[0].Attempts != 0 {
		t.Errorf("due after the wait = %+v", due)
	}

	if err := s.ClearActionTx(ctx, cheat, "ens"); err != nil {
		t.Fatal(err)
	}
	if got, _, err := s.ActionTx(ctx, cheat, "ens"); err != nil || got != "" {
		t.Errorf("the transaction after it was cleared = %q, %v", got, err)
	}
}

func TestQueues(t *testing.T) {
	s, ctx := open(t)
	if queues, err := s.Queues(ctx); err != nil || len(queues) != 0 {
		t.Fatalf("Queues of an empty database = %+v, %v", queues, err)
	}
	accept(t, s, ctx, 1, honest, fake.ModelHash)
	accept(t, s, ctx, 2, honest, fake.ModelHash)
	accept(t, s, ctx, 3, honest, otherModel)
	// Only the other model has a worker.
	if err := s.Heartbeat(ctx, "other", []string{otherModel}); err != nil {
		t.Fatal(err)
	}
	queues, err := s.Queues(ctx)
	if err != nil {
		t.Fatal(err)
	}
	unserved := queues[fake.ModelHash]
	if unserved.Waiting != 2 || unserved.Running != 0 || unserved.OldestWaiting == nil || *unserved.OldestWaiting < 0 ||
		unserved.WorkerSeen != nil || unserved.WorkersAlive != 0 {
		t.Errorf("the model nobody serves = %+v", unserved)
	}
	served := queues[otherModel]
	if served.Waiting != 1 || served.WorkerSeen == nil || served.WorkersAlive != 1 {
		t.Errorf("the served model = %+v", served)
	}

	// Its worker takes the job: running, none waiting. A second heartbeat
	// moves the time on.
	seen := *served.WorkerSeen
	time.Sleep(20 * time.Millisecond)
	if err := s.Heartbeat(ctx, "other", []string{otherModel}); err != nil {
		t.Fatal(err)
	}
	if job, err := s.Claim(ctx, "other", []string{otherModel}, lease); err != nil || job == nil {
		t.Fatal(job, err)
	}
	queues, _ = s.Queues(ctx)
	if q := queues[otherModel]; q.Waiting != 0 || q.Running != 1 || q.OldestWaiting != nil || !q.WorkerSeen.After(seen) {
		t.Errorf("the served model with its job claimed = %+v", q)
	}
	// A worker that was last seen long ago is not alive, but is remembered.
	if _, err := s.pool.Exec(ctx, `UPDATE workers SET seen_at = now() - interval '10 minutes'`); err != nil {
		t.Fatal(err)
	}
	queues, _ = s.Queues(ctx)
	if q := queues[otherModel]; q.WorkersAlive != 0 || q.WorkerSeen == nil || time.Since(*q.WorkerSeen) < 9*time.Minute {
		t.Errorf("a model whose worker is gone = %+v", q)
	}
}

// topic numbers messages as the Mirror Node would.
type topic []shared.TopicMessage

func (t *topic) post(payer string, message shared.Message) {
	*t = append(*t, shared.TopicMessage{SequenceNumber: int64(len(*t) + 1), Payer: payer, Message: message})
}

func txID(n int) string { return fmt.Sprintf("0.0.9001-1796402%03d-%09d", n, n) }

func result(provider, verdict string, n int) shared.AuditResult {
	return shared.AuditResult{V: 1, Type: "audit.result", TxID: txID(n), Provider: provider, Verdict: verdict, Method: Method}
}

func TestReconcileImportsAReplacedDatabase(t *testing.T) {
	var log topic
	// Anyone can post: a stranger's verdicts and delisting count for nothing.
	log.post(stranger, result(honest, "fail", 90))
	log.post(stranger, result(honest, "fail", 91))
	log.post(stranger, shared.ProviderDelisted{V: 1, Type: "provider.delisted", Provider: honest, Reason: "says a stranger"})
	log.post(fake.Auditor, result(honest, "pass", 1))
	log.post(fake.Auditor, result(cheat, "fail", 2))
	// A second result for a payment, even with another verdict, is not counted.
	log.post(fake.Auditor, result(cheat, "pass", 2))
	log.post(fake.Auditor, result(cheat, "fail", 3))
	reason := "score 20 after failed audit " + txID(3)
	log.post(fake.Auditor, shared.ProviderDelisted{V: 1, Type: "provider.delisted", Provider: cheat, Reason: reason})
	log.post(fake.Auditor, result(honest, "pass", 4))
	// A provider that is no longer in the registry keeps its history.
	log.post(fake.Auditor, result("gone.providers.probono.eth", "pass", 5))
	// Other message types share the log.
	log.post(fake.Auditor, shared.GrantResult{V: 1, Type: "grant.result", GrantID: "grant-1", ResultURI: "https://example.org", ResultHash: strings.Repeat("a", 64)})

	s, ctx := open(t)
	report, err := s.Reconcile(ctx, fake.Auditor, log, []string{"names-file"})
	if err != nil {
		t.Fatal(err)
	}
	if report.OnTopic != 6 || report.Imported != 6 || report.Queued != 0 || len(report.Corrections) != 3 {
		t.Errorf("report = %+v", report)
	}
	if p := provider(t, s, ctx, honest); p.Score != 62 || p.Passes != 2 || p.Fails != 0 || p.Delisted || !p.Registered {
		t.Errorf("honest = %+v", p)
	}
	if p := provider(t, s, ctx, cheat); p.Score != 20 || p.Fails != 2 || !p.Delisted || p.Reason != reason {
		t.Errorf("cheat = %+v", p)
	}
	if p := provider(t, s, ctx, "gone.providers.probono.eth"); p.Score != 61 || p.Registered || p.Account != "" {
		t.Errorf("the unregistered provider = %+v", p)
	}

	// Everything imported is posted, with its place on the topic; nothing
	// waits to be posted a second time.
	rows, _ := s.Outbox(ctx)
	if len(rows) != 6 {
		t.Fatalf("%d outbox rows", len(rows))
	}
	for i, wantSeq := range []int64{4, 5, 7, 8, 9, 10} {
		if !rows[i].Posted || !rows[i].Imported || rows[i].TopicSeq == nil || *rows[i].TopicSeq != wantSeq {
			t.Errorf("row %d = %+v, want sequence %d", i, rows[i], wantSeq)
		}
	}
	if head, _ := s.OutboxHead(ctx); head != nil {
		t.Errorf("an imported message waits to be posted: %+v", head)
	}
	// Once per payment survives: the payment cannot be audited again.
	again := audit(t, 1, honest, fake.ModelHash)
	if again.TxID != txID(1) {
		t.Fatal("the test's transaction IDs differ")
	}
	if _, err := s.AddAudit(ctx, again); !errors.Is(err, ErrAudited) {
		t.Errorf("AddAudit for a payment the topic has a result for: %v", err)
	}
	// The delisting actions are made up for.
	if actions, _ := s.Actions(ctx, cheat); len(actions) != 1 || actions[0].State != ActionPending {
		t.Errorf("actions = %+v", actions)
	}

	// A second start finds nothing to do.
	report, err = s.Reconcile(ctx, fake.Auditor, log, []string{"names-file"})
	if err != nil || report.OnTopic != 6 || report.Imported != 0 || report.Queued != 0 || len(report.Corrections) != 0 {
		t.Errorf("a second Reconcile = %+v, %v", report, err)
	}
	if rows, _ := s.Outbox(ctx); len(rows) != 6 {
		t.Errorf("%d outbox rows after a second Reconcile", len(rows))
	}
}

func TestReconcileAddsTheOutboxAfterTheTopic(t *testing.T) {
	s, ctx := open(t)
	// From 99: on the topic one pass (100); queued and not on the topic a
	// pass (100, capped) and a fail (80). The other order would give 81.
	var log topic
	for n := 1; n <= 39; n++ {
		log.post(fake.Auditor, result(honest, "pass", 100+n))
	}
	if _, err := s.Reconcile(ctx, fake.Auditor, log, nil); err != nil {
		t.Fatal(err)
	}
	var audits []NewAudit
	for n := 1; n <= 3; n++ {
		a := accept(t, s, ctx, n, honest, fake.ModelHash)
		audits = append(audits, a)
		if n == 3 {
			report(t, s, ctx, "w1", a, failing())
		} else {
			report(t, s, ctx, "w1", a, passing(a))
		}
	}
	settleAll(t, s, ctx)
	before := provider(t, s, ctx, honest)
	if before.Score != 80 {
		t.Fatalf("score before the restart = %d", before.Score)
	}

	// The first was posted; the record of that was lost with the process.
	log.post(fake.Auditor, result(honest, "pass", 1))
	report, err := s.Reconcile(ctx, fake.Auditor, log, nil)
	if err != nil {
		t.Fatal(err)
	}
	if report.OnTopic != 40 || report.Imported != 0 || report.Queued != 2 || len(report.Corrections) != 0 {
		t.Errorf("report = %+v", report)
	}
	if after := provider(t, s, ctx, honest); after != before {
		t.Errorf("provider after the restart = %+v, before %+v", after, before)
	}
	// The one the topic shows is not posted a second time.
	if a := stored(t, s, ctx, audits[0].TxID); a.State != Posted || a.TopicSequence == nil || *a.TopicSequence != 40 {
		t.Errorf("the audit whose result the topic shows = %+v", a)
	}
	if head, _ := s.OutboxHead(ctx); head == nil || head.Key != ResultKey(audits[1].TxID) {
		t.Errorf("head = %+v", head)
	}
}

func TestReconcileCorrectsAScoreAndSaysSo(t *testing.T) {
	s, ctx := open(t)
	var log topic
	log.post(fake.Auditor, result(honest, "pass", 1))
	log.post(fake.Auditor, result(honest, "fail", 2))
	if _, err := s.Reconcile(ctx, fake.Auditor, log, nil); err != nil {
		t.Fatal(err)
	}
	// Someone edited the row.
	if _, err := s.pool.Exec(ctx, `UPDATE providers SET score = 99, fails = 0 WHERE name = $1`, honest); err != nil {
		t.Fatal(err)
	}
	report, err := s.Reconcile(ctx, fake.Auditor, log, nil)
	if err != nil {
		t.Fatal(err)
	}
	want := []Correction{{
		Provider: honest,
		Had:      rating.Standing{Score: 99, Passes: 1, Fails: 0},
		Now:      rating.Standing{Score: 41, Passes: 1, Fails: 1},
	}}
	if !slices.Equal(report.Corrections, want) {
		t.Errorf("corrections = %+v", report.Corrections)
	}
	if p := provider(t, s, ctx, honest); p.Score != 41 || p.Fails != 1 {
		t.Errorf("provider = %+v", p)
	}
}

// The auditor's own provider.delisted is missing: it stopped between a fail
// and its delisting in a version that did not write them together, or the
// message was never posted and the database was replaced.
func TestReconcileQueuesAMissingDelistingOnce(t *testing.T) {
	s, ctx := open(t)
	var log topic
	log.post(fake.Auditor, result(cheat, "fail", 1))
	log.post(fake.Auditor, result(cheat, "fail", 2))
	for range 2 {
		if _, err := s.Reconcile(ctx, fake.Auditor, log, []string{"names-file"}); err != nil {
			t.Fatal(err)
		}
	}
	reason := "score 20 after failed audit " + txID(2)
	if p := provider(t, s, ctx, cheat); !p.Delisted || p.Reason != reason {
		t.Errorf("provider = %+v", p)
	}
	head, _ := s.OutboxHead(ctx)
	want := `{"provider":"` + cheat + `","reason":"` + reason + `","type":"provider.delisted","v":1}`
	if head == nil || head.Key != DelistedKey(cheat) || string(head.Message) != want {
		t.Fatalf("head = %+v", head)
	}
	if rows, _ := s.Outbox(ctx); len(rows) != 3 {
		t.Errorf("%d outbox rows, want 3", len(rows))
	}
	if actions, _ := s.Actions(ctx, cheat); len(actions) != 1 {
		t.Errorf("actions = %+v", actions)
	}
	// A provider.delisted by hand delists without touching the score.
	log.post(fake.Auditor, shared.ProviderDelisted{V: 1, Type: "provider.delisted", Provider: honest, Reason: "by hand"})
	if _, err := s.Reconcile(ctx, fake.Auditor, log, []string{"names-file"}); err != nil {
		t.Fatal(err)
	}
	if p := provider(t, s, ctx, honest); !p.Delisted || p.Reason != "by hand" || p.Score != 60 {
		t.Errorf("the provider delisted by hand = %+v", p)
	}
}

func TestSyncProvidersKeepsHistory(t *testing.T) {
	s, ctx := open(t)
	a := accept(t, s, ctx, 1, cheat, fake.ModelHash)
	report(t, s, ctx, "w1", a, failing())
	settleAll(t, s, ctx)
	// The cheat leaves the registry; the honest provider moves account; a
	// new one joins.
	if err := s.SyncProviders(ctx, map[string]string{honest: "0.0.3003", "new.providers.probono.eth": "0.0.4004"}); err != nil {
		t.Fatal(err)
	}
	if p := provider(t, s, ctx, cheat); p.Registered || p.Score != 40 || p.Fails != 1 {
		t.Errorf("the provider that left = %+v", p)
	}
	listed, err := s.Providers(ctx)
	if err != nil || len(listed) != 2 || listed[0].Name != honest || listed[0].Account != "0.0.3003" ||
		listed[1].Name != "new.providers.probono.eth" || listed[1].Score != rating.Start {
		t.Errorf("Providers = %+v, %v", listed, err)
	}
}
