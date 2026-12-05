package receipt

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"log/slog"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"
)

const (
	payment  = "0.0.1001-1796375473-000000001"
	payment2 = "0.0.1001-1796375474-000000001"
)

// fakeLedger is a network where every submission is scripted.
type fakeLedger struct {
	mu      sync.Mutex
	now     func() time.Time
	nextID  int
	submits []string // attempt IDs, in order
	// submitErr is returned by Submit; a nil error posts the message.
	submitErr error
	// lands makes a failing Submit reach consensus all the same.
	lands     bool
	lookupErr error
	states    map[string]State
	posted    map[string][]string // attempt ID -> messages on the topic
}

func newLedger(now func() time.Time) *fakeLedger {
	return &fakeLedger{now: now, states: map[string]State{}, posted: map[string][]string{}}
}

func (l *fakeLedger) NewAttempt() (string, time.Time) {
	l.mu.Lock()
	defer l.mu.Unlock()
	l.nextID++
	return fmt.Sprintf("0.0.5005@%d.%d", l.now().Unix(), l.nextID), l.now()
}

func (l *fakeLedger) Submit(_ context.Context, id string, message []byte) (uint64, error) {
	l.mu.Lock()
	defer l.mu.Unlock()
	l.submits = append(l.submits, id)
	if l.submitErr != nil && !l.lands {
		return 0, l.submitErr
	}
	// The network takes one transaction ID once.
	if len(l.posted[id]) == 0 {
		l.posted[id] = append(l.posted[id], string(message))
		l.states[id] = Posted
	}
	if l.submitErr != nil {
		return 0, l.submitErr
	}
	return uint64(len(l.posted)), nil
}

func (l *fakeLedger) Lookup(_ context.Context, id string) (State, error) {
	l.mu.Lock()
	defer l.mu.Unlock()
	if l.lookupErr != nil {
		return Unknown, l.lookupErr
	}
	return l.states[id], nil
}

func (l *fakeLedger) messages() []string {
	l.mu.Lock()
	defer l.mu.Unlock()
	var all []string
	for _, m := range l.posted {
		all = append(all, m...)
	}
	return all
}

type memRow struct {
	entry      Entry
	next       time.Time
	leaseUntil time.Time
	posted     bool
	sequence   uint64
}

type memQueue struct {
	now        func() time.Time
	mu         sync.Mutex
	rows       map[string]*memRow
	tokens     int
	err        error
	prepareErr error
	prepared   int
	importErr  error
	imports    int
	addErrFor  map[string]error
	postedErrs []error
	onClaim    func() error
}

func (q *memQueue) Import(context.Context) error {
	q.mu.Lock()
	defer q.mu.Unlock()
	q.imports++
	return q.importErr
}

func newMemQueue() *memQueue {
	return &memQueue{rows: map[string]*memRow{}, now: time.Now}
}

func (q *memQueue) Prepare(context.Context) error {
	q.mu.Lock()
	defer q.mu.Unlock()
	if q.prepareErr != nil {
		return q.prepareErr
	}
	q.prepared++
	return nil
}

func (q *memQueue) Add(_ context.Context, payment string, message []byte) error {
	now := q.now()
	q.mu.Lock()
	defer q.mu.Unlock()
	if q.err != nil {
		return q.err
	}
	if err := q.addErrFor[payment]; err != nil {
		return err
	}
	if _, ok := q.rows[payment]; !ok {
		q.rows[payment] = &memRow{entry: Entry{Payment: payment, Message: slices.Clone(message)}, next: now}
	}
	return nil
}

func (q *memQueue) Claim(_ context.Context, lease time.Duration) (*Entry, error) {
	now := q.now()
	if q.onClaim != nil {
		if err := q.onClaim(); err != nil {
			return nil, err
		}
	}
	q.mu.Lock()
	defer q.mu.Unlock()
	if q.err != nil {
		return nil, q.err
	}
	var payments []string
	for p, r := range q.rows {
		if !r.posted && !now.Before(r.next) && !now.Before(r.leaseUntil) {
			payments = append(payments, p)
		}
	}
	if len(payments) == 0 {
		return nil, nil
	}
	slices.Sort(payments)
	r := q.rows[payments[0]]
	q.tokens++
	r.entry.Lease = fmt.Sprint(q.tokens)
	r.leaseUntil = now.Add(lease)
	e := r.entry
	e.Message = slices.Clone(e.Message)
	return &e, nil
}

func (q *memQueue) leased(e *Entry) (*memRow, error) {
	if q.err != nil {
		return nil, q.err
	}
	r := q.rows[e.Payment]
	if r == nil || r.posted || r.entry.Lease != e.Lease {
		return nil, ErrLeaseLost
	}
	return r, nil
}

func (q *memQueue) SaveAttempt(_ context.Context, e *Entry) error {
	q.mu.Lock()
	defer q.mu.Unlock()
	r, err := q.leased(e)
	if err != nil {
		return err
	}
	r.entry.Attempt, r.entry.ValidStart = e.Attempt, e.ValidStart
	return nil
}

func (q *memQueue) Release(_ context.Context, e *Entry, wait time.Duration) error {
	next := q.now().Add(wait)
	q.mu.Lock()
	defer q.mu.Unlock()
	r, err := q.leased(e)
	if err != nil {
		return err
	}
	r.entry.Failures, r.entry.Lease = e.Failures, ""
	r.next, r.leaseUntil = next, time.Time{}
	return nil
}

func (q *memQueue) Posted(_ context.Context, e *Entry, sequence uint64) error {
	q.mu.Lock()
	defer q.mu.Unlock()
	if q.err != nil {
		return q.err
	}
	if len(q.postedErrs) > 0 {
		err := q.postedErrs[0]
		q.postedErrs = q.postedErrs[1:]
		if err != nil {
			return err
		}
	}
	if r := q.rows[e.Payment]; r != nil && !r.posted {
		r.posted, r.sequence, r.entry.Lease = true, sequence, ""
	}
	return nil
}

func (q *memQueue) pending() int {
	q.mu.Lock()
	defer q.mu.Unlock()
	n := 0
	for _, r := range q.rows {
		if !r.posted {
			n++
		}
	}
	return n
}

func (q *memQueue) fail(err error) {
	q.mu.Lock()
	defer q.mu.Unlock()
	q.err = err
}

type bench struct {
	t      *testing.T
	now    time.Time
	ledger *fakeLedger
	queue  *memQueue
	box    *Outbox
	logs   *bytes.Buffer
}

func newBench(t *testing.T) *bench {
	b := &bench{t: t, now: time.Unix(1796375500, 0), logs: &bytes.Buffer{}, queue: newMemQueue()}
	b.ledger = newLedger(func() time.Time { return b.now })
	b.queue.now = func() time.Time { return b.now }
	b.open()
	return b
}

func (b *bench) open() {
	b.t.Helper()
	b.box = New(b.queue, b.ledger, slog.New(slog.NewJSONHandler(b.logs, nil)))
	b.box.now = func() time.Time { return b.now }
	if err := b.box.prepare(context.Background()); err != nil {
		b.t.Fatal(err)
	}
}

func (b *bench) step() {
	b.box.round(context.Background())
}

func (b *bench) want(pending int, messages ...string) {
	b.t.Helper()
	if got := b.queue.pending(); got != pending {
		b.t.Errorf("pending = %d, want %d", got, pending)
	}
	got := b.ledger.messages()
	if len(got) != len(messages) {
		b.t.Fatalf("on the topic: %q, want %q", got, messages)
	}
	seen := map[string]int{}
	for _, m := range got {
		seen[m]++
	}
	for _, m := range messages {
		if seen[m] != 1 {
			b.t.Errorf("on the topic: %q, want %q exactly once", got, m)
		}
	}
}

func TestPosted(t *testing.T) {
	b := newBench(t)
	if err := b.box.Add(payment, []byte("one")); err != nil {
		t.Fatal(err)
	}
	b.want(1)
	b.step()
	b.want(0, "one")
	b.step()
	if len(b.ledger.submits) != 1 {
		t.Errorf("submits = %v", b.ledger.submits)
	}
	if r := b.queue.rows[payment]; !r.posted || r.sequence != 1 || r.entry.Attempt != b.ledger.submits[0] {
		t.Errorf("row = %+v", r)
	}
}

func TestAddKeepsTheFirstMessage(t *testing.T) {
	b := newBench(t)
	for _, m := range []string{"one", "another"} {
		if err := b.box.Add(payment, []byte(m)); err != nil {
			t.Fatal(err)
		}
	}
	b.open()
	if err := b.box.Add(payment, []byte("a third")); err != nil {
		t.Fatal(err)
	}
	if err := b.box.Add("../escape", []byte("x")); err == nil {
		t.Error("a payment that is not a transaction ID was accepted")
	}
	b.step()
	b.want(0, "one")
}

func TestRetryReusesTheAttempt(t *testing.T) {
	b := newBench(t)
	b.ledger.submitErr = errors.New("node unreachable")
	b.box.Add(payment, []byte("one"))
	b.step()
	b.want(1)

	b.step()
	if len(b.ledger.submits) != 1 {
		t.Fatalf("submits = %v", b.ledger.submits)
	}
	b.now = b.now.Add(minBackoff)
	b.step()
	b.ledger.submitErr = nil
	b.now = b.now.Add(2 * minBackoff)
	b.step()
	b.want(0, "one")
	if s := b.ledger.submits; len(s) != 3 || s[0] != s[1] || s[1] != s[2] {
		t.Errorf("submits = %v, want one attempt three times", s)
	}
}

func TestBackoffIsKeptAcrossRestarts(t *testing.T) {
	b := newBench(t)
	b.ledger.submitErr = errors.New("node unreachable")
	b.ledger.lookupErr = errors.New("mirror down")
	b.box.Add(payment, []byte("one"))
	for i := range 7 {
		b.step()
		b.now = b.now.Add(backoff(i + 1))
	}
	failures := func() int { return b.queue.rows[payment].entry.Failures }
	if failures() != 7 {
		t.Fatalf("failures = %d", failures())
	}
	b.now = b.now.Add(-maxBackoff)
	b.open()
	b.now = b.now.Add(maxBackoff - time.Second)
	b.step()
	if failures() != 7 {
		t.Errorf("taken before the backoff passed: failures = %d", failures())
	}
	b.now = b.now.Add(time.Second)
	b.step()
	if failures() != 8 {
		t.Errorf("not taken after the backoff: failures = %d", failures())
	}
	if len(b.ledger.submits) != 1 {
		t.Errorf("submits = %v", b.ledger.submits)
	}
}

func TestOutcomeUnknownThenFoundPosted(t *testing.T) {
	b := newBench(t)
	b.ledger.submitErr = errors.New("timed out waiting for the receipt")
	b.ledger.lands = true
	b.box.Add(payment, []byte("one"))
	b.step()
	b.want(1, "one")
	b.now = b.now.Add(minBackoff)
	b.step()
	b.want(0, "one")
	if len(b.ledger.submits) != 1 {
		t.Errorf("submits = %v", b.ledger.submits)
	}
}

func TestRestartFindsThePostedAttempt(t *testing.T) {
	b := newBench(t)
	b.ledger.submitErr = errors.New("killed")
	b.ledger.lands = true
	b.box.Add(payment, []byte("one"))
	b.step()

	b.ledger.submitErr = nil
	b.open()
	b.now = b.now.Add(minBackoff)
	b.step()
	b.want(0, "one")
	if len(b.ledger.submits) != 1 {
		t.Errorf("submits = %v", b.ledger.submits)
	}
}

func TestExpiredAttemptIsReplacedOnlyWhenItIsSurelyLost(t *testing.T) {
	b := newBench(t)
	b.ledger.submitErr = errors.New("node unreachable")
	b.box.Add(payment, []byte("one"))
	b.step()
	first := b.ledger.submits[0]

	b.now = b.now.Add(attemptValid + time.Second)
	b.step()
	if len(b.ledger.submits) != 1 {
		t.Fatalf("submitted during the wait: %v", b.ledger.submits)
	}

	b.ledger.submitErr = nil
	b.now = b.now.Add(mirrorLag + 2*time.Second)
	b.step()
	b.want(0, "one")
	if s := b.ledger.submits; len(s) != 2 || s[1] == first {
		t.Errorf("submits = %v, want a new attempt", s)
	}
}

func TestFailedAtConsensusGetsANewAttempt(t *testing.T) {
	b := newBench(t)
	b.ledger.submitErr = errors.New("exceptional receipt status INVALID_TOPIC_ID")
	b.box.Add(payment, []byte("one"))
	b.step()
	first := b.ledger.submits[0]
	b.ledger.states[first] = Failed

	b.ledger.submitErr = nil
	b.now = b.now.Add(minBackoff)
	b.step()
	b.want(0, "one")
	if s := b.ledger.submits; len(s) != 2 || s[1] == first {
		t.Errorf("submits = %v, want a new attempt", s)
	}
}

func TestLookupFailureKeepsTheAttempt(t *testing.T) {
	b := newBench(t)
	b.ledger.submitErr = errors.New("node unreachable")
	b.box.Add(payment, []byte("one"))
	b.step()
	b.ledger.lookupErr = errors.New("mirror down")
	b.now = b.now.Add(time.Hour)
	b.step()
	if len(b.ledger.submits) != 1 {
		t.Errorf("submits = %v", b.ledger.submits)
	}
	b.want(1)
}

func TestSeveralReceipts(t *testing.T) {
	b := newBench(t)
	b.box.Add(payment2, []byte("two"))
	b.box.Add(payment, []byte("one"))
	b.step()
	b.want(0, "one", "two")
}

func TestLostLeaseIsNotSubmitted(t *testing.T) {
	b := newBench(t)
	b.box.Add(payment, []byte("one"))
	e, err := b.queue.Claim(context.Background(), lease)
	if err != nil || e == nil {
		t.Fatalf("Claim = %v, %v", e, err)
	}
	b.queue.rows[payment].entry.Lease = "another gateway"
	b.box.process(context.Background(), e)
	if len(b.ledger.submits) != 0 {
		t.Errorf("submitted without the lease: %v", b.ledger.submits)
	}
	if b.box.Health() != nil {
		t.Errorf("a lost lease made the outbox unhealthy: %v", b.box.Health())
	}
}

func TestDatabaseFailureHoldsTheReceipt(t *testing.T) {
	b := newBench(t)
	b.queue.fail(errors.New("connection refused"))
	err := b.box.Add(payment, []byte(`{"receipt":"one"}`))
	if err == nil {
		t.Fatal("a receipt the database did not take counts as queued")
	}
	if h := b.box.Health(); h == nil || !strings.Contains(h.Error(), "1 receipts are held in memory") {
		t.Errorf("Health = %v", h)
	}
	if !strings.Contains(b.logs.String(), `"level":"ERROR"`) || !strings.Contains(b.logs.String(), `\"receipt\":\"one\"`) {
		t.Errorf("the held receipt is not in the log: %s", b.logs)
	}
	b.step()
	b.want(0)

	b.queue.fail(nil)
	b.now = b.now.Add(minBackoff)
	b.step()
	b.want(0, `{"receipt":"one"}`)
	if h := b.box.Health(); h != nil {
		t.Errorf("Health after recovery = %v", h)
	}
}

func TestPrepareFailureIsVisible(t *testing.T) {
	b := newBench(t)
	b.queue.prepareErr = errors.New("connection refused")
	box := New(b.queue, b.ledger, slog.New(slog.NewJSONHandler(b.logs, nil)))
	if err := box.prepare(context.Background()); err == nil {
		t.Fatal("prepare succeeded")
	}
	if h := box.Health(); h == nil || !strings.Contains(h.Error(), "database") {
		t.Errorf("Health = %v", h)
	}
	b.queue.prepareErr = nil
	if err := box.prepare(context.Background()); err != nil {
		t.Fatal(err)
	}
	if h := box.Health(); h != nil {
		t.Errorf("Health = %v", h)
	}
}

func TestRunPostsWhatIsAdded(t *testing.T) {
	b := newBench(t)
	b.box.now = time.Now
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() {
		b.box.Run(ctx)
		close(done)
	}()
	b.box.Add(payment, []byte("one"))
	deadline := time.Now().Add(5 * time.Second)
	for b.queue.pending() != 0 && time.Now().Before(deadline) {
		time.Sleep(5 * time.Millisecond)
	}
	cancel()
	<-done
	b.want(0, "one")
}

func TestRunPreparesFirst(t *testing.T) {
	q := newMemQueue()
	box := New(q, newLedger(time.Now), slog.New(slog.DiscardHandler))
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() {
		box.Run(ctx)
		close(done)
	}()
	box.Add(payment, []byte("one"))
	deadline := time.Now().Add(5 * time.Second)
	for q.pending() != 0 && time.Now().Before(deadline) {
		time.Sleep(5 * time.Millisecond)
	}
	cancel()
	<-done
	if q.prepared != 1 || q.pending() != 0 {
		t.Errorf("prepared %d times, pending %d", q.prepared, q.pending())
	}
}

func TestShutdownLogsWhatIsStillHeld(t *testing.T) {
	b := newBench(t)
	b.queue.fail(errors.New("connection refused"))
	b.box.Add(payment, []byte("one"))
	b.logs.Reset()
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	b.box.Run(ctx)
	if !strings.Contains(b.logs.String(), "receipt not stored") || !strings.Contains(b.logs.String(), `"message":"one"`) {
		t.Errorf("log = %s", b.logs)
	}
}

func TestReadDir(t *testing.T) {
	dir := t.TempDir()
	valid := time.Unix(1796375400, 0).UTC()
	os.WriteFile(filepath.Join(dir, payment+".json"), []byte(`{"payment":"`+payment+`","message":"one","attempt":"0.0.5005@1796375400.1","valid_start":"`+valid.Format(time.RFC3339Nano)+`"}`), 0o600)
	os.WriteFile(filepath.Join(dir, payment2+".json"), []byte(`{"payment":"`+payment2+`","message":"two"}`), 0o600)
	os.WriteFile(filepath.Join(dir, payment+".123.tmp"), []byte("{"), 0o600)
	os.WriteFile(filepath.Join(dir, "notes.txt"), []byte("x"), 0o600)
	bad := "0.0.1001-1796375475-000000001.json"
	os.WriteFile(filepath.Join(dir, bad), []byte(`{"payment":"other","message":"m"}`), 0o600)
	unreadable := "0.0.1001-1796375476-000000001.json"
	os.WriteFile(filepath.Join(dir, unreadable), []byte(`{"payment":"0.0.1001-1796375476-000000001","message":"m"}`), 0o000)
	canRead := os.Getuid() == 0

	entries, refused, err := ReadDir(dir)
	if err != nil {
		t.Fatal(err)
	}
	want := []Entry{
		{Payment: payment, Message: []byte("one"), Attempt: "0.0.5005@1796375400.1", ValidStart: valid},
		{Payment: payment2, Message: []byte("two")},
	}
	if len(entries) != 2 || entries[0].Payment != want[0].Payment || string(entries[0].Message) != "one" ||
		entries[0].Attempt != want[0].Attempt || !entries[0].ValidStart.Equal(valid) ||
		entries[1].Payment != payment2 || string(entries[1].Message) != "two" || entries[1].Attempt != "" || !entries[1].ValidStart.IsZero() {
		t.Errorf("entries = %+v", entries)
	}
	wantRefused := []string{bad, unreadable}
	if canRead {
		wantRefused = []string{bad}
	}
	var names []string
	for _, r := range refused {
		names = append(names, r.Name)
		if r.Reason == "" {
			t.Errorf("refused %s without a reason", r.Name)
		}
	}
	if !slices.Equal(names, wantRefused) {
		t.Errorf("refused = %v, want %v", refused, wantRefused)
	}
	files, _ := os.ReadDir(dir)
	if len(files) != 6 {
		t.Errorf("ReadDir changed the directory: %v", files)
	}

	if entries, refused, err := ReadDir(filepath.Join(dir, "missing")); err != nil || entries != nil || refused != nil {
		t.Errorf("missing directory: %v %v %v", entries, refused, err)
	}
	if _, _, err := ReadDir(filepath.Join(dir, "notes.txt")); err == nil {
		t.Error("a file was accepted as the directory")
	}
}

func TestRecorder(t *testing.T) {
	b := newBench(t)
	rec := Recorder{Provider: "node-1.probono.eth", Outbox: b.box}
	call := Call{
		Transaction: "0.0.1001@1796375473.1", Model: "llama", Amount: "1000000",
		Request: []byte(`{"model":"llama"}`), Answer: []byte(`{"choices":[{"message":{"content":"hi"}}]}`),
	}
	if err := rec.Record(call); err != nil {
		t.Fatal(err)
	}
	b.step()
	built, _ := Build(rec.Provider, call)
	want, _ := built.Encode()
	b.want(0, string(want))

	call.Model = ""
	if err := rec.Record(call); err == nil {
		t.Error("a receipt the schema refuses was queued")
	}
	b.want(0, string(want))
}

func TestImportFailureDoesNotStopPosting(t *testing.T) {
	b := newBench(t)
	b.queue.importErr = errors.New("permission denied")
	b.box.Add(payment, []byte("one"))
	b.step()
	b.want(0, "one")
	h := b.box.Health()
	if h == nil || !strings.Contains(h.Error(), "import") || strings.Contains(h.Error(), "database") {
		t.Errorf("Health = %v, want an import problem that does not blame the database", h)
	}
	if !strings.Contains(b.logs.String(), `"level":"ERROR"`) || !strings.Contains(b.logs.String(), "permission denied") {
		t.Errorf("log = %s", b.logs)
	}
	imports := b.queue.imports
	b.step()
	if b.queue.imports != imports {
		t.Errorf("the import was retried before its backoff passed")
	}
	b.queue.importErr = nil
	b.now = b.now.Add(maxBackoff)
	b.step()
	if b.queue.imports != imports+1 || b.box.Health() != nil {
		t.Errorf("imports = %d, Health = %v", b.queue.imports, b.box.Health())
	}
	b.step()
	if b.queue.imports != imports+1 {
		t.Errorf("imported again after a success: %d", b.queue.imports)
	}
}

func TestFailedFlushDoesNotBlockClaim(t *testing.T) {
	b := newBench(t)
	b.queue.addErrFor = map[string]error{payment: errors.New("value too long")}
	if err := b.box.Add(payment, []byte("held")); err == nil {
		t.Fatal("the refused receipt counts as queued")
	}
	if err := b.box.Add(payment2, []byte("two")); err != nil {
		t.Fatal(err)
	}
	b.logs.Reset()
	b.step()
	b.want(0, "two")
	log := b.logs.String()
	if !strings.Contains(log, `"level":"ERROR"`) || !strings.Contains(log, `"payment":"`+payment+`"`) || !strings.Contains(log, "value too long") {
		t.Errorf("log = %s", log)
	}
	if h := b.box.Health(); h == nil || !strings.Contains(h.Error(), "1 receipts are held in memory") {
		t.Errorf("Health = %v", h)
	}
}

func TestPostedIsRetried(t *testing.T) {
	b := newBench(t)
	b.box.postedWait = 0
	b.queue.postedErrs = []error{errors.New("connection reset"), errors.New("connection reset")}
	b.box.Add(payment, []byte("one"))
	b.step()
	if r := b.queue.rows[payment]; !r.posted {
		t.Errorf("not marked posted after two failures: %+v", r)
	}
	if strings.Contains(b.logs.String(), "receipt posted but not recorded") {
		t.Errorf("log = %s", b.logs)
	}
}

func TestPostedNotRecordedIsLogged(t *testing.T) {
	b := newBench(t)
	b.box.postedWait = 0
	fail := errors.New("connection reset")
	b.queue.postedErrs = []error{fail, fail, fail, fail, fail}
	b.box.Add(payment, []byte("one"))
	b.step()
	log := b.logs.String()
	attempt := b.ledger.submits[0]
	for _, want := range []string{`"level":"ERROR"`, `"msg":"receipt posted but not recorded"`, `"payment":"` + payment + `"`, `"transaction":"` + attempt + `"`, `"sequence":1`, "connection reset"} {
		if !strings.Contains(log, want) {
			t.Errorf("log lacks %s: %s", want, log)
		}
	}
}

func TestHoldIsCapped(t *testing.T) {
	b := newBench(t)
	b.box.holdLimit = 1
	b.queue.fail(errors.New("connection refused"))
	b.box.Add(payment, []byte(`{"receipt":"one"}`))
	b.logs.Reset()
	if err := b.box.Add(payment2, []byte(`{"receipt":"two"}`)); err == nil {
		t.Fatal("a receipt beyond the cap counts as queued")
	}
	log := b.logs.String()
	if !strings.Contains(log, `"level":"ERROR"`) || !strings.Contains(log, "not held") || !strings.Contains(log, `\"receipt\":\"two\"`) {
		t.Errorf("log = %s", log)
	}
	if h := b.box.Health(); h == nil || !strings.Contains(h.Error(), "1 receipts are held in memory") {
		t.Errorf("Health = %v", h)
	}
}

func TestStoppingIsNotADatabaseFailure(t *testing.T) {
	b := newBench(t)
	ctx, cancel := context.WithCancel(context.Background())
	b.queue.onClaim = func() error {
		cancel()
		return context.Canceled
	}
	b.box.round(ctx)
	if h := b.box.Health(); h != nil {
		t.Errorf("Health after a stop = %v", h)
	}
	if strings.Contains(b.logs.String(), `"level":"ERROR"`) {
		t.Errorf("log = %s", b.logs)
	}
}
