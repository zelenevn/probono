package outbox

import (
	"context"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"os"
	"path/filepath"
	"slices"
	"sync"
	"testing"
	"time"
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
	topic     []string
}

func newLedger(now func() time.Time) *fakeLedger {
	return &fakeLedger{now: now, states: map[string]State{}}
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
	if l.states[id] != Posted {
		l.topic = append(l.topic, string(message))
		l.states[id] = Posted
	}
	if l.submitErr != nil {
		return 0, l.submitErr
	}
	return uint64(len(l.topic)), nil
}

func (l *fakeLedger) Lookup(_ context.Context, id string) (State, error) {
	l.mu.Lock()
	defer l.mu.Unlock()
	if l.lookupErr != nil {
		return Unknown, l.lookupErr
	}
	return l.states[id], nil
}

func (l *fakeLedger) set(edit func()) {
	l.mu.Lock()
	defer l.mu.Unlock()
	edit()
}

func (l *fakeLedger) messages() []string {
	l.mu.Lock()
	defer l.mu.Unlock()
	return slices.Clone(l.topic)
}

// clock is a time the test moves by hand.
type clock struct {
	mu sync.Mutex
	t  time.Time
}

func (c *clock) now() time.Time {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.t
}

func (c *clock) add(d time.Duration) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.t = c.t.Add(d)
}

var quiet = slog.New(slog.NewTextHandler(io.Discard, nil))

func open(t *testing.T, dir string, ledger *fakeLedger, c *clock) *Outbox {
	t.Helper()
	o, err := Open(dir, ledger, quiet)
	if err != nil {
		t.Fatal(err)
	}
	o.now = c.now
	return o
}

// step works on the head once, as Run would.
func step(o *Outbox) bool {
	e := o.head()
	if e == nil {
		return false
	}
	o.process(context.Background(), e)
	return true
}

func add(t *testing.T, o *Outbox, key, message string) {
	t.Helper()
	if _, added, err := o.Add(key, []byte(message)); err != nil || !added {
		t.Fatalf("Add(%s) = %v, %v", key, added, err)
	}
}

func TestPostsInTheOrderAddedNotTheOrderOfKeys(t *testing.T) {
	c := &clock{t: time.Unix(1796400000, 0)}
	ledger := newLedger(c.now)
	o := open(t, t.TempDir(), ledger, c)
	// Keys that sort the other way round.
	add(t, o, "audit.result:0.0.9-3-000000003", "third key, first message")
	add(t, o, "audit.result:0.0.9-2-000000002", "second")
	add(t, o, "audit.result:0.0.9-1-000000001", "third")
	for step(o) {
	}
	want := []string{"third key, first message", "second", "third"}
	if got := ledger.messages(); !slices.Equal(got, want) {
		t.Errorf("topic = %v, want %v", got, want)
	}
	if o.Pending() != 0 {
		t.Errorf("Pending = %d", o.Pending())
	}
}

func TestOneMessagePerKeyEver(t *testing.T) {
	c := &clock{t: time.Unix(1796400000, 0)}
	ledger := newLedger(c.now)
	dir := t.TempDir()
	o := open(t, dir, ledger, c)
	add(t, o, "audit.result:0.0.9-1-000000001", "pass")
	// Before it is posted, after it is posted, and after a restart: the key
	// keeps its first message.
	check := func(o *Outbox, when string) {
		t.Helper()
		stored, added, err := o.Add("audit.result:0.0.9-1-000000001", []byte("fail"))
		if err != nil || added || string(stored) != "pass" {
			t.Errorf("%s: Add = %q, %v, %v", when, stored, added, err)
		}
	}
	check(o, "queued")
	for step(o) {
	}
	check(o, "posted")
	if e, ok := o.Get("audit.result:0.0.9-1-000000001"); !ok || !e.Posted || string(e.Message) != "pass" {
		t.Errorf("Get = %+v, %v", e, ok)
	}
	reopened := open(t, dir, ledger, c)
	check(reopened, "after a restart")
	for step(reopened) {
	}
	if got := ledger.messages(); !slices.Equal(got, []string{"pass"}) {
		t.Errorf("topic = %v", got)
	}
	if entries := reopened.Entries(); len(entries) != 1 || !entries[0].Posted {
		t.Errorf("Entries = %+v", entries)
	}

	for _, key := range []string{"", "../escape", "UPPER", "a b"} {
		if _, _, err := o.Add(key, []byte("x")); err == nil {
			t.Errorf("key %q was taken", key)
		}
	}
	if _, _, err := o.Add("ok", nil); err == nil {
		t.Error("an empty message was taken")
	}
}

func TestAFailingHeadHoldsTheQueue(t *testing.T) {
	c := &clock{t: time.Unix(1796400000, 0)}
	ledger := newLedger(c.now)
	o := open(t, t.TempDir(), ledger, c)
	ledger.set(func() { ledger.submitErr = errors.New("network down") })
	add(t, o, "a", "first")
	add(t, o, "b", "second")
	if !step(o) {
		t.Fatal("nothing was due")
	}
	// The head waits out its backoff; the second message does not overtake.
	if step(o) {
		t.Error("a message was worked on during the head's backoff")
	}
	if got := ledger.messages(); len(got) != 0 {
		t.Errorf("topic = %v", got)
	}
	ledger.set(func() { ledger.submitErr = nil })
	c.add(minBackoff)
	for step(o) {
	}
	if got := ledger.messages(); !slices.Equal(got, []string{"first", "second"}) {
		t.Errorf("topic = %v", got)
	}
	// One attempt for the first message, reused by the retry.
	if ledger.submits[0] != ledger.submits[1] || len(ledger.submits) != 3 {
		t.Errorf("submits = %v", ledger.submits)
	}
}

func TestRestartBetweenSubmitAndRecordPostsOnce(t *testing.T) {
	c := &clock{t: time.Unix(1796400000, 0)}
	ledger := newLedger(c.now)
	dir := t.TempDir()
	o := open(t, dir, ledger, c)
	// The submission reaches the topic, but the outbox only sees an error:
	// the same as a crash right after submitting.
	ledger.set(func() { ledger.submitErr, ledger.lands = errors.New("connection reset"), true })
	add(t, o, "a", "first")
	add(t, o, "b", "second")
	step(o)
	if o.Pending() != 2 {
		t.Fatalf("Pending = %d", o.Pending())
	}

	ledger.set(func() { ledger.submitErr, ledger.lands = nil, false })
	reopened := open(t, dir, ledger, c)
	if reopened.Pending() != 2 {
		t.Fatalf("Pending after a restart = %d", reopened.Pending())
	}
	for step(reopened) {
	}
	if got := ledger.messages(); !slices.Equal(got, []string{"first", "second"}) {
		t.Errorf("topic = %v", got)
	}
	// The first was found posted by its attempt, not submitted again.
	if len(ledger.submits) != 2 {
		t.Errorf("submits = %v", ledger.submits)
	}
}

func TestLostAttemptIsReplacedOnlyWhenItCannotLand(t *testing.T) {
	c := &clock{t: time.Unix(1796400000, 0)}
	ledger := newLedger(c.now)
	o := open(t, t.TempDir(), ledger, c)
	ledger.set(func() { ledger.submitErr = errors.New("network down") })
	add(t, o, "a", "first")
	step(o)
	first := ledger.submits[0]

	// Past its valid time but within the Mirror Node's lag: wait, do not
	// submit a second transaction.
	c.add(attemptValid + time.Second)
	step(o)
	if len(ledger.submits) != 1 {
		t.Fatalf("submitted during the Mirror Node's lag: %v", ledger.submits)
	}
	// Past the lag and still not shown: a new attempt is safe.
	ledger.set(func() { ledger.submitErr = nil })
	c.add(mirrorLag + 2*time.Second)
	for step(o) {
	}
	if len(ledger.submits) != 2 || ledger.submits[1] == first {
		t.Errorf("submits = %v", ledger.submits)
	}
	if got := ledger.messages(); !slices.Equal(got, []string{"first"}) {
		t.Errorf("topic = %v", got)
	}
}

func TestMirrorDownKeepsTheAttempt(t *testing.T) {
	c := &clock{t: time.Unix(1796400000, 0)}
	ledger := newLedger(c.now)
	o := open(t, t.TempDir(), ledger, c)
	ledger.set(func() { ledger.submitErr, ledger.lands = errors.New("timeout"), true })
	add(t, o, "a", "first")
	step(o)
	ledger.set(func() { ledger.lookupErr = errors.New("mirror down") })
	c.add(attemptValid + mirrorLag + time.Minute)
	step(o)
	if len(ledger.submits) != 1 || o.Pending() != 1 {
		t.Errorf("submits = %v, pending %d", ledger.submits, o.Pending())
	}
	ledger.set(func() { ledger.lookupErr = nil })
	c.add(maxBackoff)
	for step(o) {
	}
	if got := ledger.messages(); !slices.Equal(got, []string{"first"}) || o.Pending() != 0 {
		t.Errorf("topic = %v, pending %d", got, o.Pending())
	}
}

func TestMarkPostedSkipsAMessage(t *testing.T) {
	c := &clock{t: time.Unix(1796400000, 0)}
	ledger := newLedger(c.now)
	dir := t.TempDir()
	o := open(t, dir, ledger, c)
	add(t, o, "a", "first")
	add(t, o, "b", "second")
	if err := o.MarkPosted("a"); err != nil {
		t.Fatal(err)
	}
	if err := o.MarkPosted("unknown"); err != nil {
		t.Fatal(err)
	}
	for step(o) {
	}
	if got := ledger.messages(); !slices.Equal(got, []string{"second"}) {
		t.Errorf("topic = %v", got)
	}
	if reopened := open(t, dir, ledger, c); reopened.Pending() != 0 {
		t.Errorf("Pending after a restart = %d", reopened.Pending())
	}
}

func TestRunPostsWhatIsAdded(t *testing.T) {
	c := &clock{t: time.Unix(1796400000, 0)}
	ledger := newLedger(c.now)
	o := open(t, t.TempDir(), ledger, c)
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() { o.Run(ctx); close(done) }()
	add(t, o, "a", "first")
	add(t, o, "b", "second")
	deadline := time.Now().Add(5 * time.Second)
	for o.Pending() != 0 && time.Now().Before(deadline) {
		time.Sleep(time.Millisecond)
	}
	cancel()
	<-done
	if got := ledger.messages(); !slices.Equal(got, []string{"first", "second"}) {
		t.Errorf("topic = %v", got)
	}
}

func TestOpenRefusesBrokenFilesAndClearsTemporaryOnes(t *testing.T) {
	c := &clock{t: time.Unix(1796400000, 0)}
	dir := t.TempDir()
	o := open(t, dir, newLedger(c.now), c)
	add(t, o, "a", "first")
	os.WriteFile(filepath.Join(dir, "000000000001.json.123.tmp"), []byte("half"), 0o600)
	if _, err := Open(dir, newLedger(c.now), quiet); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(filepath.Join(dir, "000000000001.json.123.tmp")); !errors.Is(err, os.ErrNotExist) {
		t.Error("the temporary file is still there")
	}
	os.WriteFile(filepath.Join(dir, "000000000002.json"), []byte(`{"number":3,"key":"b","message":"x"}`), 0o600)
	if _, err := Open(dir, newLedger(c.now), quiet); err == nil {
		t.Error("a file with another number inside was loaded")
	}
	os.WriteFile(filepath.Join(dir, "000000000002.json"), []byte(`{"number":2,"key":"a","message":"x"}`), 0o600)
	if _, err := Open(dir, newLedger(c.now), quiet); err == nil {
		t.Error("a second message for a key was loaded")
	}
}
