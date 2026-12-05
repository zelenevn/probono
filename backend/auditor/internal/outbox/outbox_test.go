package outbox

import (
	"context"
	"errors"
	"fmt"
	"io"
	"log/slog"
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
	sequences map[string]uint64
	topic     []string
}

func newLedger(now func() time.Time) *fakeLedger {
	return &fakeLedger{now: now, states: map[string]State{}, sequences: map[string]uint64{}}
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
		l.sequences[id] = uint64(len(l.topic))
	}
	if l.submitErr != nil {
		return 0, l.submitErr
	}
	return l.sequences[id], nil
}

func (l *fakeLedger) Lookup(_ context.Context, id string) (State, uint64, error) {
	l.mu.Lock()
	defer l.mu.Unlock()
	if l.lookupErr != nil {
		return Unknown, 0, l.lookupErr
	}
	return l.states[id], l.sequences[id], nil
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

// memQueue is the outbox table in memory.
type memQueue struct {
	mu        sync.Mutex
	rows      []*Row
	posted    map[int64]bool
	sequences map[int64]uint64
	failed    map[int64]int
	// postedErr fails OutboxPosted, as a database that went away would.
	postedErr error
}

func newQueue(messages ...string) *memQueue {
	q := &memQueue{posted: map[int64]bool{}, sequences: map[int64]uint64{}, failed: map[int64]int{}}
	for _, m := range messages {
		q.add(m)
	}
	return q
}

func (q *memQueue) add(message string) {
	q.mu.Lock()
	defer q.mu.Unlock()
	id := int64(len(q.rows) + 1)
	q.rows = append(q.rows, &Row{ID: id, Key: fmt.Sprintf("key-%d", id), Message: []byte(message)})
}

func (q *memQueue) OutboxHead(context.Context) (*Row, error) {
	q.mu.Lock()
	defer q.mu.Unlock()
	for _, row := range q.rows {
		if !q.posted[row.ID] {
			head := *row
			return &head, nil
		}
	}
	return nil, nil
}

func (q *memQueue) OutboxAttempt(_ context.Context, id int64, attempt string, validStart time.Time) error {
	q.mu.Lock()
	defer q.mu.Unlock()
	q.rows[id-1].Attempt, q.rows[id-1].ValidStart = attempt, validStart
	return nil
}

func (q *memQueue) OutboxPosted(_ context.Context, id int64, sequence uint64) error {
	q.mu.Lock()
	defer q.mu.Unlock()
	if q.postedErr != nil {
		return q.postedErr
	}
	q.posted[id], q.sequences[id] = true, sequence
	return nil
}

func (q *memQueue) OutboxFailed(_ context.Context, id int64) error {
	q.mu.Lock()
	defer q.mu.Unlock()
	q.failed[id]++
	return nil
}

func (q *memQueue) pending() int {
	q.mu.Lock()
	defer q.mu.Unlock()
	return len(q.rows) - len(q.posted)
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

func setup(messages ...string) (*Publisher, *memQueue, *fakeLedger, *clock) {
	c := &clock{t: time.Unix(1796400000, 0)}
	ledger := newLedger(c.now)
	queue := newQueue(messages...)
	p := New(queue, ledger, quiet, time.Millisecond)
	p.now = c.now
	return p, queue, ledger, c
}

// drain steps until nothing more can be done now.
func drain(p *Publisher) {
	for p.step(context.Background()) {
	}
}

func TestPostsInQueueOrderWithSequenceNumbers(t *testing.T) {
	p, queue, ledger, _ := setup("first", "second", "third")
	drain(p)
	if got := ledger.messages(); !slices.Equal(got, []string{"first", "second", "third"}) {
		t.Errorf("topic = %v", got)
	}
	if queue.pending() != 0 || queue.sequences[1] != 1 || queue.sequences[3] != 3 {
		t.Errorf("pending %d, sequences %v", queue.pending(), queue.sequences)
	}
	// Nothing queued: nothing to do.
	if p.step(context.Background()) {
		t.Error("a step on an empty queue did something")
	}
}

func TestAFailingHeadHoldsTheQueue(t *testing.T) {
	p, queue, ledger, c := setup("first", "second")
	ledger.set(func() { ledger.submitErr = errors.New("network down") })
	drain(p)
	// The head waits out its backoff; the second message does not overtake.
	drain(p)
	if got := ledger.messages(); len(got) != 0 {
		t.Errorf("topic = %v", got)
	}
	if len(ledger.submits) != 1 || queue.failed[1] != 1 || queue.failed[2] != 0 {
		t.Errorf("submits = %v, failed = %v", ledger.submits, queue.failed)
	}
	ledger.set(func() { ledger.submitErr = nil })
	c.add(minBackoff)
	drain(p)
	if got := ledger.messages(); !slices.Equal(got, []string{"first", "second"}) {
		t.Errorf("topic = %v", got)
	}
	// One attempt for the first message, reused by the retry.
	if len(ledger.submits) != 3 || ledger.submits[0] != ledger.submits[1] {
		t.Errorf("submits = %v", ledger.submits)
	}
}

func TestBackoffGrowsToAMinute(t *testing.T) {
	p, _, ledger, c := setup("first")
	ledger.set(func() { ledger.submitErr = errors.New("network down") })
	for i, want := range []time.Duration{2, 4, 8, 16, 32, 60} {
		drain(p)
		if got := p.next.Sub(c.now()); got != want*time.Second {
			t.Errorf("backoff %d = %s, want %ds", i+1, got, want)
		}
		c.add(want * time.Second)
	}
}

func TestRestartBetweenSubmitAndRecordPostsOnce(t *testing.T) {
	p, queue, ledger, c := setup("first", "second")
	// The submission reaches the topic, but the publisher only sees an
	// error: the same as a crash right after submitting.
	ledger.set(func() { ledger.submitErr, ledger.lands = errors.New("connection reset"), true })
	drain(p)
	if queue.pending() != 2 {
		t.Fatalf("pending = %d", queue.pending())
	}

	// A new process: a new publisher on the same queue.
	ledger.set(func() { ledger.submitErr, ledger.lands = nil, false })
	restarted := New(queue, ledger, quiet, time.Millisecond)
	restarted.now = c.now
	drain(restarted)
	if got := ledger.messages(); !slices.Equal(got, []string{"first", "second"}) {
		t.Errorf("topic = %v", got)
	}
	// The first was found posted by its attempt, with its place on the
	// topic, not submitted again.
	if len(ledger.submits) != 2 || queue.sequences[1] != 1 {
		t.Errorf("submits = %v, sequences = %v", ledger.submits, queue.sequences)
	}
}

// The message is on the topic but the database cannot be told: the row
// stays the head, and is found posted, not submitted a second time.
func TestPostedButNotRecorded(t *testing.T) {
	p, queue, ledger, c := setup("first", "second")
	queue.mu.Lock()
	queue.postedErr = errors.New("database gone")
	queue.mu.Unlock()
	drain(p)
	if got := ledger.messages(); !slices.Equal(got, []string{"first"}) || queue.pending() != 2 {
		t.Fatalf("topic = %v, pending %d", got, queue.pending())
	}
	queue.mu.Lock()
	queue.postedErr = nil
	queue.mu.Unlock()
	c.add(minBackoff)
	drain(p)
	if got := ledger.messages(); !slices.Equal(got, []string{"first", "second"}) || queue.pending() != 0 {
		t.Errorf("topic = %v, pending %d", got, queue.pending())
	}
	if len(ledger.submits) != 2 {
		t.Errorf("submits = %v", ledger.submits)
	}
}

func TestLostAttemptIsReplacedOnlyWhenItCannotLand(t *testing.T) {
	p, _, ledger, c := setup("first")
	ledger.set(func() { ledger.submitErr = errors.New("network down") })
	drain(p)
	first := ledger.submits[0]

	// Past its valid time but within the Mirror Node's lag: wait, do not
	// submit a second transaction.
	c.add(attemptValid + time.Second)
	drain(p)
	if len(ledger.submits) != 1 {
		t.Fatalf("submitted during the Mirror Node's lag: %v", ledger.submits)
	}
	// Past the lag and still not shown: a new attempt is safe.
	ledger.set(func() { ledger.submitErr = nil })
	c.add(mirrorLag + 2*time.Second)
	drain(p)
	if len(ledger.submits) != 2 || ledger.submits[1] == first {
		t.Errorf("submits = %v", ledger.submits)
	}
	if got := ledger.messages(); !slices.Equal(got, []string{"first"}) {
		t.Errorf("topic = %v", got)
	}
}

func TestAttemptRefusedAtConsensusIsReplaced(t *testing.T) {
	p, queue, ledger, c := setup("first")
	ledger.set(func() { ledger.submitErr = errors.New("receipt: INSUFFICIENT_PAYER_BALANCE") })
	drain(p)
	first := ledger.submits[0]
	ledger.set(func() { ledger.states[first], ledger.submitErr = Failed, nil })
	c.add(minBackoff)
	drain(p)
	if len(ledger.submits) != 2 || ledger.submits[1] == first || queue.pending() != 0 {
		t.Errorf("submits = %v, pending %d", ledger.submits, queue.pending())
	}
}

func TestMirrorDownKeepsTheAttempt(t *testing.T) {
	p, queue, ledger, c := setup("first")
	ledger.set(func() { ledger.submitErr, ledger.lands = errors.New("timeout"), true })
	drain(p)
	ledger.set(func() { ledger.lookupErr = errors.New("mirror down") })
	c.add(attemptValid + mirrorLag + time.Minute)
	drain(p)
	if len(ledger.submits) != 1 || queue.pending() != 1 {
		t.Errorf("submits = %v, pending %d", ledger.submits, queue.pending())
	}
	ledger.set(func() { ledger.lookupErr = nil })
	c.add(maxBackoff)
	drain(p)
	if got := ledger.messages(); !slices.Equal(got, []string{"first"}) || queue.pending() != 0 {
		t.Errorf("topic = %v, pending %d", got, queue.pending())
	}
}

func TestRunPostsWhatIsQueued(t *testing.T) {
	queue := newQueue("first")
	ledger := newLedger(time.Now)
	p := New(queue, ledger, quiet, time.Millisecond)
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() { p.Run(ctx); close(done) }()
	queue.add("second")
	deadline := time.Now().Add(5 * time.Second)
	for queue.pending() != 0 && time.Now().Before(deadline) {
		time.Sleep(time.Millisecond)
	}
	cancel()
	<-done
	if got := ledger.messages(); !slices.Equal(got, []string{"first", "second"}) {
		t.Errorf("topic = %v", got)
	}
}
