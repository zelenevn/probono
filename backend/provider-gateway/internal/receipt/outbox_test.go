package receipt

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"log/slog"
	"os"
	"path/filepath"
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

type bench struct {
	t      *testing.T
	dir    string
	now    time.Time
	ledger *fakeLedger
	box    *Outbox
	logs   *bytes.Buffer
}

func newBench(t *testing.T) *bench {
	b := &bench{t: t, dir: t.TempDir(), now: time.Unix(1796375500, 0), logs: &bytes.Buffer{}}
	b.ledger = newLedger(func() time.Time { return b.now })
	b.open()
	return b
}

// open starts a new outbox on the same directory, as a restart does.
func (b *bench) open() {
	b.t.Helper()
	box, err := Open(b.dir, b.ledger, slog.New(slog.NewJSONHandler(b.logs, nil)))
	if err != nil {
		b.t.Fatal(err)
	}
	box.now = func() time.Time { return b.now }
	b.box = box
}

// step runs every receipt that is due, once.
func (b *bench) step() {
	for _, e := range b.box.due() {
		b.box.process(context.Background(), e)
	}
}

func (b *bench) files() []string {
	b.t.Helper()
	matches, err := filepath.Glob(filepath.Join(b.dir, "*"))
	if err != nil {
		b.t.Fatal(err)
	}
	return matches
}

func (b *bench) want(pending int, messages ...string) {
	b.t.Helper()
	if got := b.box.Pending(); got != pending {
		b.t.Errorf("pending = %d, want %d", got, pending)
	}
	if got := len(b.files()); got != pending {
		b.t.Errorf("files = %v, want %d", b.files(), pending)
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
}

func TestAddKeepsTheFirstMessage(t *testing.T) {
	b := newBench(t)
	for _, m := range []string{"one", "another"} {
		if err := b.box.Add(payment, []byte(m)); err != nil {
			t.Fatal(err)
		}
	}
	// Also when the file is there and the memory of it is not.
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

	// Not due again before the backoff has passed.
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

// The submission failed for the gateway but reached the network. The next
// step must find that out instead of posting a second message.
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

// The same after a crash between the submission and the bookkeeping.
func TestRestartFindsThePostedAttempt(t *testing.T) {
	b := newBench(t)
	b.ledger.submitErr = errors.New("killed")
	b.ledger.lands = true
	b.box.Add(payment, []byte("one"))
	b.step()

	b.ledger.submitErr = nil
	b.open()
	if b.box.Pending() != 1 {
		t.Fatalf("pending after restart = %d", b.box.Pending())
	}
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

	// Past its validity, but the Mirror Node may still be about to show it.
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
	// Long past the attempt's life: without an answer it still is not replaced.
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
	for b.box.Pending() != 0 && time.Now().Before(deadline) {
		time.Sleep(5 * time.Millisecond)
	}
	cancel()
	<-done
	b.want(0, "one")
}

func TestOpen(t *testing.T) {
	dir := t.TempDir()
	log := slog.New(slog.DiscardHandler)
	// Leftovers of an unfinished write go; other files are left alone.
	os.WriteFile(filepath.Join(dir, payment+".123.tmp"), []byte("{"), 0o600)
	os.WriteFile(filepath.Join(dir, "notes.txt"), []byte("x"), 0o600)
	box, err := Open(dir, newLedger(time.Now), log)
	if err != nil || box.Pending() != 0 {
		t.Fatalf("Open = %v, pending %d", err, box.Pending())
	}
	if _, err := os.Stat(filepath.Join(dir, payment+".123.tmp")); err == nil {
		t.Error("the temporary file is still there")
	}

	// A receipt file that cannot be read stops the start: guessing would risk
	// a lost or a doubled receipt.
	os.WriteFile(filepath.Join(dir, payment+".json"), []byte(`{"payment":"other","message":"m"}`), 0o600)
	if _, err := Open(dir, newLedger(time.Now), log); err == nil {
		t.Error("a receipt file with another payment inside was accepted")
	}

	if _, err := Open(filepath.Join(dir, "notes.txt"), newLedger(time.Now), log); err == nil {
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
