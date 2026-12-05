// Package outbox posts the auditor's queued messages to the topic: one
// message per key, posted once, strictly in the order queued, across retries
// and restarts. The queue itself is a table (internal/store).
package outbox

import (
	"context"
	"log/slog"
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
	// Lookup asks the Mirror Node what became of an attempt. For a posted
	// one, sequence is the message's number on the topic, or 0 when the
	// Mirror Node did not say.
	Lookup(ctx context.Context, id string) (state State, sequence uint64, err error)
}

// Row is a queued message.
type Row struct {
	// ID orders the queue.
	ID      int64
	Key     string
	Message []byte // the canonical JSON, never rebuilt
	// Attempt is the transaction ID of the try in progress, empty when
	// there is none.
	Attempt    string
	ValidStart time.Time
}

// Queue is the outbox table.
type Queue interface {
	// OutboxHead returns the first row that is not posted, nil when all are.
	OutboxHead(ctx context.Context) (*Row, error)
	// OutboxAttempt saves the row's attempt before it is submitted; an empty
	// attempt clears it.
	OutboxAttempt(ctx context.Context, id int64, attempt string, validStart time.Time) error
	// OutboxPosted marks the row posted; sequence 0 means not known.
	OutboxPosted(ctx context.Context, id int64, sequence uint64) error
	// OutboxFailed counts a try that did not end in a posted message.
	OutboxFailed(ctx context.Context, id int64) error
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
	queueTimeout  = 15 * time.Second
	minBackoff    = 2 * time.Second
	maxBackoff    = time.Minute
)

// Publisher posts the queue's head, and nothing behind it until the head is
// on the topic: the topic carries the messages in queue order.
type Publisher struct {
	queue  Queue
	ledger Ledger
	log    *slog.Logger
	now    func() time.Time
	poll   time.Duration

	// The row being waited on: its failures so far and when to work on it
	// again. Only Run touches these.
	waitID   int64
	failures int
	next     time.Time
}

// New returns a publisher that looks at the queue every poll when it has
// nothing to do.
func New(queue Queue, ledger Ledger, log *slog.Logger, poll time.Duration) *Publisher {
	return &Publisher{queue: queue, ledger: ledger, log: log, now: time.Now, poll: poll}
}

// Run posts queued messages until ctx ends, one at a time, in queue order.
// A message that cannot be posted holds back the ones behind it.
func (p *Publisher) Run(ctx context.Context) {
	timer := time.NewTimer(0)
	defer timer.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-timer.C:
		}
		for ctx.Err() == nil && p.step(ctx) {
		}
		timer.Reset(p.poll)
	}
}

// step moves the head one step forward and reports whether it was posted, so
// that the next row can be looked at right away.
func (p *Publisher) step(ctx context.Context) bool {
	qctx, cancel := context.WithTimeout(ctx, queueTimeout)
	row, err := p.queue.OutboxHead(qctx)
	cancel()
	if err != nil {
		if ctx.Err() == nil {
			p.log.Error("the outbox could not be read", "err", clip(err.Error()))
		}
		return false
	}
	if row == nil {
		return false
	}
	if row.ID != p.waitID {
		p.waitID, p.failures, p.next = row.ID, 0, time.Time{}
	}
	now := p.now()
	if now.Before(p.next) {
		return false
	}

	if row.Attempt != "" {
		lctx, cancel := context.WithTimeout(ctx, lookupTimeout)
		state, sequence, err := p.ledger.Lookup(lctx, row.Attempt)
		cancel()
		switch {
		case err != nil:
			p.retry(ctx, row, "the Mirror Node could not be asked about the message", err)
			return false
		case state == Posted:
			return p.finish(ctx, row, sequence)
		case state == Failed:
			p.log.Warn("message transaction failed at consensus, posting it again", "key", row.Key, "attempt", row.Attempt)
			row.Attempt = ""
		case now.After(row.ValidStart.Add(attemptValid + mirrorLag)):
			// It can no longer reach consensus and never did.
			row.Attempt = ""
		case now.After(row.ValidStart.Add(attemptValid)):
			// Too late to submit it again, too early to be sure it is lost.
			p.next = row.ValidStart.Add(attemptValid + mirrorLag).Add(time.Second)
			return false
		}
	}
	if row.Attempt == "" {
		// Saved before it is submitted: after a crash the next run finds out
		// what became of this attempt before it makes another.
		row.Attempt, row.ValidStart = p.ledger.NewAttempt()
		qctx, cancel := context.WithTimeout(ctx, queueTimeout)
		err := p.queue.OutboxAttempt(qctx, row.ID, row.Attempt, row.ValidStart)
		cancel()
		if err != nil {
			p.retry(ctx, row, "the attempt could not be saved", err)
			return false
		}
	}
	sctx, cancel := context.WithTimeout(ctx, submitTimeout)
	sequence, err := p.ledger.Submit(sctx, row.Attempt, row.Message)
	cancel()
	if err != nil {
		p.retry(ctx, row, "the message could not be posted", err)
		return false
	}
	return p.finish(ctx, row, sequence)
}

// retry leaves the message queued. The attempt is kept: whether it reached
// the network is not known here, and a second transaction could post the
// message twice.
func (p *Publisher) retry(ctx context.Context, row *Row, msg string, err error) {
	if ctx.Err() != nil {
		return
	}
	p.failures++
	backoff := maxBackoff
	if p.failures < 6 {
		backoff = minBackoff << (p.failures - 1)
	}
	p.next = p.now().Add(backoff)
	level := slog.LevelWarn
	if p.failures >= 3 {
		level = slog.LevelError
	}
	p.log.Log(ctx, level, msg, "key", row.Key, "attempt", row.Attempt,
		"failures", p.failures, "retry_in", backoff.String(), "err", clip(err.Error()))
	qctx, cancel := context.WithTimeout(ctx, queueTimeout)
	defer cancel()
	if err := p.queue.OutboxFailed(qctx, row.ID); err != nil {
		p.log.Warn("the failed try could not be counted", "key", row.Key, "err", clip(err.Error()))
	}
}

// finish records that the message is on the topic. If that cannot be
// written, the row stays the head with its attempt, and the next step finds
// the attempt posted: the message is not submitted again.
func (p *Publisher) finish(ctx context.Context, row *Row, sequence uint64) bool {
	// The message is on the topic whatever happens to ctx now.
	qctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), queueTimeout)
	defer cancel()
	if err := p.queue.OutboxPosted(qctx, row.ID, sequence); err != nil {
		p.retry(ctx, row, "the posted message could not be recorded", err)
		return false
	}
	attrs := []any{"key", row.Key, "attempt", row.Attempt}
	if sequence != 0 {
		attrs = append(attrs, "sequence", sequence)
	}
	p.log.Info("message posted", attrs...)
	return true
}

func clip(s string) string {
	const limit = 512
	if len(s) > limit {
		return s[:limit]
	}
	return s
}
