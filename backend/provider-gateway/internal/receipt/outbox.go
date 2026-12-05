package receipt

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"log/slog"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"time"
)

// State is what the network says about one attempt to post a receipt.
type State int

const (
	// Unknown: the Mirror Node does not show the attempt (yet).
	Unknown State = iota
	Posted
	// Failed: the attempt reached consensus and was refused.
	Failed
)

// Ledger posts messages to the receipt log. An attempt is one Hedera
// transaction ID: the network accepts it at most once, however often it is
// submitted, which is what lets a retry reuse it safely.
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

// entry is one receipt waiting to be posted. The exported fields are its file.
type entry struct {
	Payment    string    `json:"payment"` // Mirror Node form; also the file name
	Message    string    `json:"message"` // the canonical JSON, never rebuilt
	Attempt    string    `json:"attempt,omitempty"`
	ValidStart time.Time `json:"valid_start,omitzero"`

	next     time.Time // when to work on it again
	failures int
}

// Outbox keeps each receipt in a file until it is on the topic, so a restart
// or an outage of the network loses none and posts none twice.
type Outbox struct {
	dir    string
	ledger Ledger
	log    *slog.Logger
	now    func() time.Time

	mu      sync.Mutex
	entries map[string]*entry
	wake    chan struct{}
}

// Open creates dir if needed and loads the receipts left from an earlier run.
func Open(dir string, ledger Ledger, log *slog.Logger) (*Outbox, error) {
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return nil, fmt.Errorf("receipt outbox: %w", err)
	}
	o := &Outbox{
		dir: dir, ledger: ledger, log: log, now: time.Now,
		entries: make(map[string]*entry),
		wake:    make(chan struct{}, 1),
	}
	files, err := os.ReadDir(dir)
	if err != nil {
		return nil, fmt.Errorf("receipt outbox: %w", err)
	}
	for _, f := range files {
		name, isEntry := strings.CutSuffix(f.Name(), ".json")
		if !isEntry || !txIDPattern.MatchString(name) {
			// A temporary file from a write that did not finish.
			if strings.HasSuffix(f.Name(), ".tmp") {
				os.Remove(filepath.Join(dir, f.Name()))
			}
			continue
		}
		raw, err := os.ReadFile(filepath.Join(dir, f.Name()))
		if err != nil {
			return nil, fmt.Errorf("receipt outbox: %w", err)
		}
		var e entry
		if err := json.Unmarshal(raw, &e); err != nil || e.Payment != name || e.Message == "" {
			return nil, fmt.Errorf("receipt outbox: %s is not a receipt file", f.Name())
		}
		o.entries[name] = &e
	}
	// Probe now rather than at the first paid call: the image must be given a
	// writable directory.
	probe := filepath.Join(dir, "probe.tmp")
	if err := os.WriteFile(probe, nil, 0o600); err != nil {
		return nil, fmt.Errorf("receipt outbox: the directory is not writable: %w", err)
	}
	os.Remove(probe)
	return o, nil
}

// Pending is the number of receipts not yet on the topic.
func (o *Outbox) Pending() int {
	o.mu.Lock()
	defer o.mu.Unlock()
	return len(o.entries)
}

// Add queues the receipt of one payment. payment is the transaction ID in the
// Mirror Node form. A payment that is already queued keeps its first message:
// two different receipts for one payment are never posted.
func (o *Outbox) Add(payment string, message []byte) error {
	if !txIDPattern.MatchString(payment) {
		return errors.New("receipt outbox: malformed transaction ID")
	}
	e := &entry{Payment: payment, Message: string(message)}
	o.mu.Lock()
	defer o.mu.Unlock()
	if _, queued := o.entries[payment]; queued {
		return nil
	}
	if err := o.save(e, true); err != nil {
		if errors.Is(err, fs.ErrExist) {
			return nil
		}
		return err
	}
	o.entries[payment] = e
	select {
	case o.wake <- struct{}{}:
	default:
	}
	return nil
}

func (o *Outbox) path(payment string) string {
	return filepath.Join(o.dir, payment+".json")
}

// save writes the entry's file through a temporary file, so a crash leaves
// either the old content or the new. With create it fails with fs.ErrExist
// rather than replace a file.
func (o *Outbox) save(e *entry, create bool) error {
	raw, err := json.Marshal(e)
	if err != nil {
		return err
	}
	tmp, err := os.CreateTemp(o.dir, e.Payment+".*.tmp")
	if err != nil {
		return fmt.Errorf("receipt outbox: %w", err)
	}
	defer os.Remove(tmp.Name())
	_, err = tmp.Write(raw)
	if err == nil {
		err = tmp.Sync()
	}
	if cerr := tmp.Close(); err == nil {
		err = cerr
	}
	if err != nil {
		return fmt.Errorf("receipt outbox: %w", err)
	}
	if create {
		// Link, unlike rename, refuses to replace an existing file.
		err = os.Link(tmp.Name(), o.path(e.Payment))
	} else {
		err = os.Rename(tmp.Name(), o.path(e.Payment))
	}
	if err != nil {
		return fmt.Errorf("receipt outbox: %w", err)
	}
	return nil
}

// Run posts queued receipts until ctx ends. Receipts are posted one at a
// time, oldest payment first.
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
		for _, e := range o.due() {
			if ctx.Err() != nil {
				return
			}
			o.process(ctx, e)
		}
		timer.Reset(idlePoll)
	}
}

func (o *Outbox) due() []*entry {
	now := o.now()
	o.mu.Lock()
	defer o.mu.Unlock()
	var due []*entry
	for _, e := range o.entries {
		if !now.Before(e.next) {
			due = append(due, e)
		}
	}
	sort.Slice(due, func(i, j int) bool { return due[i].Payment < due[j].Payment })
	return due
}

// process moves one receipt a step forward. Only Run calls it, so an entry is
// never worked on twice at once.
func (o *Outbox) process(ctx context.Context, e *entry) {
	now := o.now()
	if e.Attempt != "" {
		lctx, cancel := context.WithTimeout(ctx, lookupTimeout)
		state, err := o.ledger.Lookup(lctx, e.Attempt)
		cancel()
		switch {
		case err != nil:
			o.retry(e, "the Mirror Node could not be asked about the receipt", err)
			return
		case state == Posted:
			o.finish(e, 0)
			return
		case state == Failed:
			o.log.Warn("receipt transaction failed at consensus, posting it again", "payment", e.Payment, "attempt", e.Attempt)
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
		if err := o.save(e, false); err != nil {
			e.Attempt = ""
			o.retry(e, "the receipt file could not be written", err)
			return
		}
	}
	sctx, cancel := context.WithTimeout(ctx, submitTimeout)
	sequence, err := o.ledger.Submit(sctx, e.Attempt, []byte(e.Message))
	cancel()
	if err != nil {
		o.retry(e, "the receipt could not be posted", err)
		return
	}
	o.finish(e, sequence)
}

func (o *Outbox) schedule(e *entry, at time.Time) {
	o.mu.Lock()
	e.next = at
	o.mu.Unlock()
}

// retry leaves the receipt queued. The attempt is kept: whether it reached
// the network is not known here, and a second transaction could post the
// receipt twice.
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
	o.log.Log(context.Background(), level, msg, "payment", e.Payment, "attempt", e.Attempt,
		"failures", e.failures, "retry_in", backoff.String(), "err", clip(err.Error()))
}

func (o *Outbox) finish(e *entry, sequence uint64) {
	attrs := []any{"payment", e.Payment, "attempt", e.Attempt}
	if sequence != 0 {
		attrs = append(attrs, "sequence", sequence)
	}
	if err := os.Remove(o.path(e.Payment)); err != nil && !errors.Is(err, fs.ErrNotExist) {
		// The receipt is posted; the file would only make the next run look
		// its attempt up again and find it posted.
		attrs = append(attrs, "err", clip(err.Error()))
	}
	o.mu.Lock()
	delete(o.entries, e.Payment)
	o.mu.Unlock()
	o.log.Info("receipt posted", attrs...)
}

func clip(s string) string {
	const limit = 512
	if len(s) > limit {
		return s[:limit]
	}
	return s
}

// Recorder builds the receipt of each served call and queues it.
type Recorder struct {
	Provider string // the provider's ENS name
	Outbox   *Outbox
}

// Record writes the receipt to the outbox and returns; posting happens in
// Outbox.Run.
func (r Recorder) Record(call Call) error {
	built, err := Build(r.Provider, call)
	if err != nil {
		return err
	}
	message, err := built.Encode()
	if err != nil {
		return err
	}
	return r.Outbox.Add(built.TxID, message)
}
