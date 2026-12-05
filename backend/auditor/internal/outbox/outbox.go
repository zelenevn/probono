// Package outbox keeps every message the auditor posts in a file until it is
// on the topic, and remembers it afterwards: one message per key, posted
// once, in the order queued, across retries and restarts.
package outbox

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"sync"
	"time"
)

// State is what the network says about one attempt to post a message.
type State int

const (
	// Unknown: the Mirror Node does not show the attempt (yet).
	Unknown State = iota
	Posted
	// Failed: the attempt reached consensus and was refused.
	Failed
)

// Ledger posts messages to the topic. An attempt is one Hedera transaction
// ID: the network accepts it at most once, however often it is submitted,
// which is what lets a retry reuse it safely.
type Ledger interface {
	// NewAttempt returns a fresh transaction ID and the time it becomes valid.
	NewAttempt() (id string, validStart time.Time)
	// Submit sends the message under the attempt's ID and waits for the
	// result. A nil error means the message is on the topic. Any error leaves
	// the outcome open: Lookup settles it.
	Submit(ctx context.Context, id string, message []byte) (sequence uint64, err error)
	// Lookup asks the Mirror Node what became of an attempt.
	Lookup(ctx context.Context, id string) (State, error)
}

const (
	// attemptValid is how long after its valid start a transaction can still
	// reach consensus: the SDK's default valid duration.
	attemptValid = 120 * time.Second
	// mirrorLag is how long after that the Mirror Node is given to show it.
	// Only then is an attempt it does not show given up for a new one.
	mirrorLag = 60 * time.Second

	submitTimeout = 45 * time.Second
	lookupTimeout = 15 * time.Second
	minBackoff    = 2 * time.Second
	maxBackoff    = time.Minute
	idlePoll      = time.Second
)

// keyPattern is what a key may be: it is logged and compared, never a path.
var keyPattern = regexp.MustCompile(`^[a-z0-9.:-]{1,200}$`)

// entry is one message. The exported fields are its file, named by Number.
type entry struct {
	// Number orders the queue: messages are posted in the order they were
	// added.
	Number     int64     `json:"number"`
	Key        string    `json:"key"`
	Message    string    `json:"message"` // the canonical JSON, never rebuilt
	Attempt    string    `json:"attempt,omitempty"`
	ValidStart time.Time `json:"valid_start,omitzero"`
	// Posted entries stay on disk: they are how a key is known to be used.
	Posted bool `json:"posted,omitempty"`

	next     time.Time // when to work on it again
	failures int
}

// Entry is a message as callers see it.
type Entry struct {
	Key     string
	Message []byte
	Posted  bool
}

// Outbox holds the queue. Only the first message that is not posted is ever
// worked on, so the topic carries the messages in the order they were added.
type Outbox struct {
	dir    string
	ledger Ledger
	log    *slog.Logger
	now    func() time.Time

	mu      sync.Mutex
	entries map[string]*entry
	queue   []*entry // not posted, by Number
	last    int64
	wake    chan struct{}
}

// Open creates dir if needed and loads the messages of earlier runs.
func Open(dir string, ledger Ledger, log *slog.Logger) (*Outbox, error) {
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return nil, fmt.Errorf("outbox: %w", err)
	}
	o := &Outbox{
		dir: dir, ledger: ledger, log: log, now: time.Now,
		entries: make(map[string]*entry),
		wake:    make(chan struct{}, 1),
	}
	files, err := os.ReadDir(dir)
	if err != nil {
		return nil, fmt.Errorf("outbox: %w", err)
	}
	for _, f := range files {
		name, isEntry := strings.CutSuffix(f.Name(), ".json")
		if !isEntry {
			// A temporary file from a write that did not finish.
			if strings.HasSuffix(f.Name(), ".tmp") {
				os.Remove(filepath.Join(dir, f.Name()))
			}
			continue
		}
		raw, err := os.ReadFile(filepath.Join(dir, f.Name()))
		if err != nil {
			return nil, fmt.Errorf("outbox: %w", err)
		}
		var e entry
		if err := json.Unmarshal(raw, &e); err != nil || fileName(e.Number) != name || !keyPattern.MatchString(e.Key) || e.Message == "" {
			return nil, fmt.Errorf("outbox: %s is not a message file", f.Name())
		}
		if _, twice := o.entries[e.Key]; twice {
			return nil, fmt.Errorf("outbox: %s holds a second message for %s", f.Name(), e.Key)
		}
		o.entries[e.Key] = &e
		o.last = max(o.last, e.Number)
		if !e.Posted {
			o.queue = append(o.queue, &e)
		}
	}
	sort.Slice(o.queue, func(i, j int) bool { return o.queue[i].Number < o.queue[j].Number })
	// Probe now rather than at the first verdict: the image must be given a
	// writable directory.
	probe := filepath.Join(dir, "probe.tmp")
	if err := os.WriteFile(probe, nil, 0o600); err != nil {
		return nil, fmt.Errorf("outbox: the directory is not writable: %w", err)
	}
	os.Remove(probe)
	return o, nil
}

func fileName(number int64) string {
	return fmt.Sprintf("%012d", number)
}

// Pending is the number of messages not yet on the topic.
func (o *Outbox) Pending() int {
	o.mu.Lock()
	defer o.mu.Unlock()
	return len(o.queue)
}

// Add queues a message under a key. A key that was ever added keeps its
// first message, posted or not: stored is that message and added is false.
// Two different messages for one key are never posted.
func (o *Outbox) Add(key string, message []byte) (stored []byte, added bool, err error) {
	if !keyPattern.MatchString(key) {
		return nil, false, errors.New("outbox: malformed key")
	}
	if len(message) == 0 {
		return nil, false, errors.New("outbox: empty message")
	}
	o.mu.Lock()
	defer o.mu.Unlock()
	if e, known := o.entries[key]; known {
		return []byte(e.Message), false, nil
	}
	e := &entry{Number: o.last + 1, Key: key, Message: string(message)}
	if err := o.save(e); err != nil {
		return nil, false, err
	}
	o.last = e.Number
	o.entries[key] = e
	o.queue = append(o.queue, e)
	select {
	case o.wake <- struct{}{}:
	default:
	}
	return message, true, nil
}

// Get is the message stored under a key.
func (o *Outbox) Get(key string) (Entry, bool) {
	o.mu.Lock()
	defer o.mu.Unlock()
	e, ok := o.entries[key]
	if !ok {
		return Entry{}, false
	}
	return Entry{Key: e.Key, Message: []byte(e.Message), Posted: e.Posted}, true
}

// Entries lists every message, posted or not, in the order added.
func (o *Outbox) Entries() []Entry {
	o.mu.Lock()
	defer o.mu.Unlock()
	all := make([]*entry, 0, len(o.entries))
	for _, e := range o.entries {
		all = append(all, e)
	}
	sort.Slice(all, func(i, j int) bool { return all[i].Number < all[j].Number })
	out := make([]Entry, len(all))
	for i, e := range all {
		out[i] = Entry{Key: e.Key, Message: []byte(e.Message), Posted: e.Posted}
	}
	return out
}

// MarkPosted records that the topic already holds a message for the key, so
// the queued one is not posted. Call it before Run.
func (o *Outbox) MarkPosted(key string) error {
	o.mu.Lock()
	defer o.mu.Unlock()
	e, ok := o.entries[key]
	if !ok || e.Posted {
		return nil
	}
	return o.markPosted(e)
}

// markPosted is called with the lock held.
func (o *Outbox) markPosted(e *entry) error {
	e.Posted = true
	if err := o.save(e); err != nil {
		e.Posted = false
		return err
	}
	for i, queued := range o.queue {
		if queued == e {
			o.queue = append(o.queue[:i], o.queue[i+1:]...)
			break
		}
	}
	return nil
}

// save writes the entry's file through a temporary file, so a crash leaves
// either the old content or the new.
func (o *Outbox) save(e *entry) error {
	raw, err := json.Marshal(e)
	if err != nil {
		return err
	}
	return WriteFile(filepath.Join(o.dir, fileName(e.Number)+".json"), raw, 0o600)
}

// WriteFile replaces a file atomically: it writes a temporary file next to
// it, syncs it and renames it over the target.
func WriteFile(path string, data []byte, mode os.FileMode) error {
	tmp, err := os.CreateTemp(filepath.Dir(path), filepath.Base(path)+".*.tmp")
	if err != nil {
		return err
	}
	defer os.Remove(tmp.Name())
	_, err = tmp.Write(data)
	if err == nil {
		err = tmp.Chmod(mode)
	}
	if err == nil {
		err = tmp.Sync()
	}
	if cerr := tmp.Close(); err == nil {
		err = cerr
	}
	if err != nil {
		return err
	}
	return os.Rename(tmp.Name(), path)
}

// Run posts queued messages until ctx ends, one at a time, in the order
// added. A message that cannot be posted holds back the ones behind it.
func (o *Outbox) Run(ctx context.Context) {
	timer := time.NewTimer(0)
	defer timer.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-o.wake:
		case <-timer.C:
		}
		for ctx.Err() == nil {
			e := o.head()
			if e == nil {
				break
			}
			o.process(ctx, e)
		}
		timer.Reset(idlePoll)
	}
}

// head is the first message that is not posted, or nil when there is none or
// it is not due yet.
func (o *Outbox) head() *entry {
	o.mu.Lock()
	defer o.mu.Unlock()
	if len(o.queue) == 0 || o.now().Before(o.queue[0].next) {
		return nil
	}
	return o.queue[0]
}

// process moves one message a step forward. Only Run calls it, so an entry
// is never worked on twice at once.
func (o *Outbox) process(ctx context.Context, e *entry) {
	now := o.now()
	if e.Attempt != "" {
		lctx, cancel := context.WithTimeout(ctx, lookupTimeout)
		state, err := o.ledger.Lookup(lctx, e.Attempt)
		cancel()
		switch {
		case err != nil:
			o.retry(e, "the Mirror Node could not be asked about the message", err)
			return
		case state == Posted:
			o.finish(e, 0)
			return
		case state == Failed:
			o.log.Warn("message transaction failed at consensus, posting it again", "key", e.Key, "attempt", e.Attempt)
			e.Attempt = ""
		case now.After(e.ValidStart.Add(attemptValid + mirrorLag)):
			// It can no longer reach consensus and never did.
			e.Attempt = ""
		case now.After(e.ValidStart.Add(attemptValid)):
			// Too late to submit it again, too early to be sure it is lost.
			o.schedule(e, e.ValidStart.Add(attemptValid+mirrorLag).Add(time.Second))
			return
		}
	}
	if e.Attempt == "" {
		// Saved before it is submitted: after a crash the next run finds out
		// what became of this attempt before it makes another.
		e.Attempt, e.ValidStart = o.ledger.NewAttempt()
		if err := o.save(e); err != nil {
			e.Attempt = ""
			o.retry(e, "the message file could not be written", err)
			return
		}
	}
	sctx, cancel := context.WithTimeout(ctx, submitTimeout)
	sequence, err := o.ledger.Submit(sctx, e.Attempt, []byte(e.Message))
	cancel()
	if err != nil {
		o.retry(e, "the message could not be posted", err)
		return
	}
	o.finish(e, sequence)
}

func (o *Outbox) schedule(e *entry, at time.Time) {
	o.mu.Lock()
	e.next = at
	o.mu.Unlock()
}

// retry leaves the message queued. The attempt is kept: whether it reached
// the network is not known here, and a second transaction could post the
// message twice.
func (o *Outbox) retry(e *entry, msg string, err error) {
	e.failures++
	backoff := maxBackoff
	if e.failures < 6 {
		backoff = minBackoff << (e.failures - 1)
	}
	o.schedule(e, o.now().Add(backoff))
	level := slog.LevelWarn
	if e.failures >= 3 {
		level = slog.LevelError
	}
	o.log.Log(context.Background(), level, msg, "key", e.Key, "attempt", e.Attempt,
		"failures", e.failures, "retry_in", backoff.String(), "err", clip(err.Error()))
}

func (o *Outbox) finish(e *entry, sequence uint64) {
	attrs := []any{"key", e.Key, "attempt", e.Attempt}
	if sequence != 0 {
		attrs = append(attrs, "sequence", sequence)
	}
	o.mu.Lock()
	err := o.markPosted(e)
	if err != nil {
		// The message is posted; the file would only make the next run look
		// its attempt up again and find it posted. Take it off the queue so
		// the ones behind it go on.
		e.Posted = true
		for i, queued := range o.queue {
			if queued == e {
				o.queue = append(o.queue[:i], o.queue[i+1:]...)
				break
			}
		}
		attrs = append(attrs, "err", clip(err.Error()))
	}
	o.mu.Unlock()
	o.log.Info("message posted", attrs...)
}

func clip(s string) string {
	const limit = 512
	if len(s) > limit {
		return s[:limit]
	}
	return s
}
