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

	lease         = 5 * time.Minute
	dbTimeout     = 10 * time.Second
	addTimeout    = 3 * time.Second
	importTimeout = time.Minute
	holdLimit     = 10000
	postedTries   = 3
	flushInARow   = 3
)

var ErrLeaseLost = errors.New("receipt outbox: the lease on the receipt was lost")

type Entry struct {
	Payment    string
	Message    []byte
	Attempt    string
	ValidStart time.Time
	Failures   int
	Lease      string
}

type Queue interface {
	Prepare(ctx context.Context) error
	Import(ctx context.Context) error
	Add(ctx context.Context, payment string, message []byte) error
	Claim(ctx context.Context, lease time.Duration) (*Entry, error)
	SaveAttempt(ctx context.Context, e *Entry) error
	Release(ctx context.Context, e *Entry, wait time.Duration) error
	Posted(ctx context.Context, e *Entry, sequence uint64) error
}

type Outbox struct {
	queue  Queue
	ledger Ledger
	log    *slog.Logger
	now    func() time.Time

	postedWait time.Duration
	holdLimit  int

	imported       bool
	importFailures int
	nextImport     time.Time
	flushFailures  int
	nextFlush      time.Time

	mu            sync.Mutex
	held          map[string][]byte
	failing       bool
	importFailing bool
	wake          chan struct{}
}

func New(queue Queue, ledger Ledger, log *slog.Logger) *Outbox {
	return &Outbox{
		queue: queue, ledger: ledger, log: log, now: time.Now,
		postedWait: time.Second, holdLimit: holdLimit,
		held: make(map[string][]byte),
		wake: make(chan struct{}, 1),
	}
}

func (o *Outbox) Health() error {
	o.mu.Lock()
	defer o.mu.Unlock()
	var parts []string
	if o.failing {
		parts = append(parts, "the database is not available")
	}
	if len(o.held) > 0 {
		parts = append(parts, fmt.Sprintf("%d receipts are held in memory", len(o.held)))
	}
	if o.importFailing {
		parts = append(parts, "the import of old receipt files failed and is retried")
	}
	if len(parts) == 0 {
		return nil
	}
	return errors.New("receipts: " + strings.Join(parts, "; "))
}

func (o *Outbox) healthy() {
	o.mu.Lock()
	o.failing = false
	o.mu.Unlock()
}

func (o *Outbox) unhealthy() {
	o.mu.Lock()
	o.failing = true
	o.mu.Unlock()
}

func (o *Outbox) Add(payment string, message []byte) error {
	if !txIDPattern.MatchString(payment) {
		return errors.New("receipt outbox: malformed transaction ID")
	}
	ctx, cancel := context.WithTimeout(context.Background(), addTimeout)
	err := o.queue.Add(ctx, payment, message)
	cancel()
	if err != nil {
		o.mu.Lock()
		_, held := o.held[payment]
		full := !held && len(o.held) >= o.holdLimit
		if !held && !full {
			o.held[payment] = append([]byte(nil), message...)
		}
		o.failing = true
		o.mu.Unlock()
		if full {
			o.log.Error("receipt not held: the database did not take it and the in-memory hold is full", "payment", payment,
				"message", string(message), "limit", o.holdLimit, "err", clip(err.Error()))
			return fmt.Errorf("receipt outbox: not stored, and not held because the hold is full: %w", err)
		}
		o.log.Error("receipt held in memory: the database did not take it", "payment", payment,
			"message", string(message), "err", clip(err.Error()))
		return fmt.Errorf("receipt outbox: held in memory until the database takes it: %w", err)
	}
	o.healthy()
	o.signal()
	return nil
}

func (o *Outbox) signal() {
	select {
	case o.wake <- struct{}{}:
	default:
	}
}

func (o *Outbox) Run(ctx context.Context) {
	defer o.drop()
	timer := time.NewTimer(0)
	defer timer.Stop()
	prepared := false
	failures := 0
	for {
		select {
		case <-ctx.Done():
			return
		case <-o.wake:
		case <-timer.C:
		}
		if !prepared {
			if err := o.prepare(ctx); err != nil {
				failures++
				timer.Reset(backoff(failures))
				continue
			}
			prepared = true
		}
		o.round(ctx)
		timer.Reset(idlePoll)
	}
}

func (o *Outbox) prepare(ctx context.Context) error {
	if err := o.queue.Prepare(ctx); err != nil {
		if ctx.Err() != nil {
			return err
		}
		o.unhealthy()
		o.log.Error("the receipt database could not be prepared", "err", clip(err.Error()))
		return err
	}
	o.healthy()
	return nil
}

func (o *Outbox) round(ctx context.Context) {
	o.importFiles(ctx)
	o.flush(ctx)
	for ctx.Err() == nil {
		cctx, cancel := context.WithTimeout(ctx, dbTimeout)
		e, err := o.queue.Claim(cctx, lease)
		cancel()
		if err != nil {
			if ctx.Err() != nil {
				return
			}
			o.unhealthy()
			o.log.Error("no receipt could be taken from the database", "err", clip(err.Error()))
			return
		}
		o.healthy()
		if e == nil {
			return
		}
		o.process(ctx, e)
	}
}

func (o *Outbox) importFiles(ctx context.Context) {
	if o.imported || o.now().Before(o.nextImport) {
		return
	}
	ictx, cancel := context.WithTimeout(ctx, importTimeout)
	err := o.queue.Import(ictx)
	cancel()
	if err != nil {
		if ctx.Err() != nil {
			return
		}
		o.importFailures++
		wait := backoff(o.importFailures)
		o.nextImport = o.now().Add(wait)
		o.mu.Lock()
		o.importFailing = true
		o.mu.Unlock()
		o.log.Error("the old receipt files could not be imported; posting goes on and the import is retried",
			"failures", o.importFailures, "retry_in", wait.String(), "err", clip(err.Error()))
		return
	}
	o.imported = true
	o.mu.Lock()
	o.importFailing = false
	o.mu.Unlock()
}

func (o *Outbox) flush(ctx context.Context) bool {
	o.mu.Lock()
	payments := make([]string, 0, len(o.held))
	for p := range o.held {
		payments = append(payments, p)
	}
	o.mu.Unlock()
	if len(payments) == 0 {
		return true
	}
	if o.now().Before(o.nextFlush) {
		return false
	}
	sort.Strings(payments)
	failed, inARow := 0, 0
	for i, p := range payments {
		if ctx.Err() != nil {
			return false
		}
		o.mu.Lock()
		message := o.held[p]
		o.mu.Unlock()
		actx, cancel := context.WithTimeout(ctx, addTimeout)
		err := o.queue.Add(actx, p, message)
		cancel()
		if err != nil && ctx.Err() != nil {
			return false
		}
		if err != nil {
			failed++
			inARow++
			o.log.Error("held receipt could not be stored; it stays held", "payment", p, "err", clip(err.Error()))
			if inARow >= flushInARow {
				o.log.Error("storing held receipts stopped after failures in a row; retried later", "failures_in_a_row", inARow,
					"not_tried", len(payments)-i-1)
				break
			}
			continue
		}
		inARow = 0
		o.mu.Lock()
		delete(o.held, p)
		o.mu.Unlock()
		o.log.Info("held receipt stored", "payment", p)
	}
	if failed > 0 {
		o.unhealthy()
		o.flushFailures++
		o.nextFlush = o.now().Add(backoff(o.flushFailures))
		return false
	}
	o.flushFailures = 0
	o.healthy()
	return true
}

func (o *Outbox) drop() {
	ctx, cancel := context.WithTimeout(context.Background(), dbTimeout)
	defer cancel()
	o.nextFlush = time.Time{}
	if o.flush(ctx) {
		return
	}
	o.mu.Lock()
	defer o.mu.Unlock()
	for p, message := range o.held {
		o.log.Error("receipt not stored: the gateway stops while the database does not take it", "payment", p, "message", string(message))
	}
}

func (o *Outbox) write(ctx context.Context) (context.Context, context.CancelFunc) {
	return context.WithTimeout(context.WithoutCancel(ctx), dbTimeout)
}

// process moves one receipt a step forward. The lease the queue gave with it
// keeps any other gateway from working on it at the same time.
func (o *Outbox) process(ctx context.Context, e *Entry) {
	now := o.now()
	if e.Attempt != "" {
		lctx, cancel := context.WithTimeout(ctx, lookupTimeout)
		state, err := o.ledger.Lookup(lctx, e.Attempt)
		cancel()
		switch {
		case err != nil:
			o.retry(ctx, e, "the Mirror Node could not be asked about the receipt", err)
			return
		case state == Posted:
			o.finish(ctx, e, 0)
			return
		case state == Failed:
			o.log.Warn("receipt transaction failed at consensus, posting it again", "payment", e.Payment, "attempt", e.Attempt)
			e.Attempt = ""
		case now.After(e.ValidStart.Add(attemptValid + mirrorLag)):
			// It can no longer reach consensus and never did.
			e.Attempt = ""
		case now.After(e.ValidStart.Add(attemptValid)):
			// Too late to submit it again, too early to be sure it is lost.
			o.schedule(ctx, e, e.ValidStart.Add(attemptValid+mirrorLag).Add(time.Second).Sub(now))
			return
		}
	}
	if e.Attempt == "" {
		// Saved before it is submitted: after a crash the next run finds out
		// what became of this attempt before it makes another.
		e.Attempt, e.ValidStart = o.ledger.NewAttempt()
		wctx, cancel := o.write(ctx)
		err := o.queue.SaveAttempt(wctx, e)
		cancel()
		if errors.Is(err, ErrLeaseLost) {
			o.log.Warn("receipt left alone: another gateway holds it", "payment", e.Payment)
			return
		}
		if err != nil {
			e.Attempt = ""
			o.unhealthy()
			o.retry(ctx, e, "the receipt attempt could not be saved", err)
			return
		}
	}
	sctx, cancel := context.WithTimeout(ctx, submitTimeout)
	sequence, err := o.ledger.Submit(sctx, e.Attempt, e.Message)
	cancel()
	if err != nil {
		o.retry(ctx, e, "the receipt could not be posted", err)
		return
	}
	o.finish(ctx, e, sequence)
}

func backoff(failures int) time.Duration {
	if failures < 6 {
		return minBackoff << (failures - 1)
	}
	return maxBackoff
}

func (o *Outbox) schedule(ctx context.Context, e *Entry, wait time.Duration) {
	wctx, cancel := o.write(ctx)
	err := o.queue.Release(wctx, e, wait)
	cancel()
	switch {
	case errors.Is(err, ErrLeaseLost):
		o.log.Warn("receipt left alone: another gateway holds it", "payment", e.Payment)
	case err != nil:
		o.unhealthy()
		o.log.Error("the receipt could not be scheduled; it is taken again when its lease ends", "payment", e.Payment,
			"lease", lease.String(), "err", clip(err.Error()))
	}
}

// retry leaves the receipt queued. The attempt is kept: whether it reached
// the network is not known here, and a second transaction could post the
// receipt twice.
func (o *Outbox) retry(ctx context.Context, e *Entry, msg string, err error) {
	e.Failures++
	wait := backoff(e.Failures)
	o.schedule(ctx, e, wait)
	level := slog.LevelWarn
	if e.Failures >= 3 {
		level = slog.LevelError
	}
	o.log.Log(context.Background(), level, msg, "payment", e.Payment, "attempt", e.Attempt,
		"failures", e.Failures, "retry_in", wait.String(), "err", clip(err.Error()))
}

func (o *Outbox) finish(ctx context.Context, e *Entry, sequence uint64) {
	var err error
	for try := range postedTries {
		if try > 0 {
			time.Sleep(o.postedWait * time.Duration(try))
		}
		wctx, cancel := o.write(ctx)
		err = o.queue.Posted(wctx, e, sequence)
		cancel()
		if err == nil {
			break
		}
	}
	if err != nil {
		o.unhealthy()
		o.log.Error("receipt posted but not recorded", "payment", e.Payment, "transaction", e.Attempt, "sequence", sequence,
			"tries", postedTries, "err", clip(err.Error()))
		return
	}
	attrs := []any{"payment", e.Payment, "attempt", e.Attempt}
	if sequence != 0 {
		attrs = append(attrs, "sequence", sequence)
	}
	o.log.Info("receipt posted", attrs...)
}

func clip(s string) string {
	const limit = 512
	if len(s) > limit {
		return s[:limit]
	}
	return s
}

type fileEntry struct {
	Payment    string    `json:"payment"`
	Message    string    `json:"message"`
	Attempt    string    `json:"attempt,omitempty"`
	ValidStart time.Time `json:"valid_start,omitzero"`
}

type Refused struct {
	Name   string
	Reason string
}

func ReadDir(dir string) (entries []Entry, refused []Refused, err error) {
	files, err := os.ReadDir(dir)
	if errors.Is(err, fs.ErrNotExist) {
		return nil, nil, nil
	}
	if err != nil {
		return nil, nil, fmt.Errorf("receipt files: %w", err)
	}
	for _, f := range files {
		name, isEntry := strings.CutSuffix(f.Name(), ".json")
		if !isEntry || !txIDPattern.MatchString(name) {
			continue
		}
		raw, err := os.ReadFile(filepath.Join(dir, f.Name()))
		if err != nil {
			refused = append(refused, Refused{Name: f.Name(), Reason: clip(err.Error())})
			continue
		}
		var e fileEntry
		if err := json.Unmarshal(raw, &e); err != nil || e.Payment != name || e.Message == "" {
			refused = append(refused, Refused{Name: f.Name(), Reason: "not a receipt file"})
			continue
		}
		entries = append(entries, Entry{Payment: e.Payment, Message: []byte(e.Message), Attempt: e.Attempt, ValidStart: e.ValidStart})
	}
	return entries, refused, nil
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

func (r Recorder) Health() error {
	return r.Outbox.Health()
}
