// Package delist carries out what follows a provider's delisting outside the
// receipt log: today, marking it in the policy signer's stand-in name file.
package delist

import (
	"context"
	"log/slog"
	"sync"
	"time"
)

// Delister is one place a delisting has to reach. Delist must be safe to
// repeat: it is called again after a failure and after every restart.
//
// The ENS delister (the provider's status record on Sepolia) is not built;
// it is one more implementation of this interface.
type Delister interface {
	// Name identifies the action in GET /providers.
	Name() string
	Delist(ctx context.Context, provider string) error
}

// The states of an action.
const (
	Pending = "pending"
	Done    = "done"
	Failed  = "failed"
)

// Action is where one delister stands for one provider.
type Action struct {
	Action string `json:"action"`
	State  string `json:"state"`
	// Error says why the last try failed; the action is tried again.
	Error string `json:"error,omitempty"`
}

type task struct {
	provider string
	delister Delister
	state    string
	err      string
	failures int
	next     time.Time
}

const (
	actionTimeout = 30 * time.Second
	idlePoll      = time.Second
)

// Runner runs every delister for every delisted provider until it succeeds.
type Runner struct {
	delisters  []Delister
	log        *slog.Logger
	minBackoff time.Duration
	maxBackoff time.Duration

	mu    sync.Mutex
	tasks map[string][]*task // by provider, in the order of delisters
	wake  chan struct{}
}

// NewRunner returns a runner that waits minBackoff after a first failure and
// twice as long after each further one, up to maxBackoff.
func NewRunner(delisters []Delister, log *slog.Logger, minBackoff, maxBackoff time.Duration) *Runner {
	return &Runner{
		delisters: delisters, log: log, minBackoff: minBackoff, maxBackoff: maxBackoff,
		tasks: make(map[string][]*task),
		wake:  make(chan struct{}, 1),
	}
}

// Enqueue starts the actions for a provider. A provider that was enqueued
// before is left as it is.
func (r *Runner) Enqueue(provider string) {
	r.mu.Lock()
	defer r.mu.Unlock()
	if _, known := r.tasks[provider]; known {
		return
	}
	tasks := make([]*task, len(r.delisters))
	for i, d := range r.delisters {
		tasks[i] = &task{provider: provider, delister: d, state: Pending}
	}
	r.tasks[provider] = tasks
	select {
	case r.wake <- struct{}{}:
	default:
	}
}

// Actions is the state of every action for a provider; empty when no action
// is configured or the provider was not enqueued.
func (r *Runner) Actions(provider string) []Action {
	r.mu.Lock()
	defer r.mu.Unlock()
	actions := make([]Action, 0, len(r.tasks[provider]))
	for _, t := range r.tasks[provider] {
		actions = append(actions, Action{Action: t.delister.Name(), State: t.state, Error: t.err})
	}
	return actions
}

// Run works on the actions until ctx ends.
func (r *Runner) Run(ctx context.Context) {
	timer := time.NewTimer(0)
	defer timer.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-r.wake:
		case <-timer.C:
		}
		for _, t := range r.due() {
			if ctx.Err() != nil {
				return
			}
			r.try(ctx, t)
		}
		// A retry is never due sooner than the shortest backoff.
		timer.Reset(min(idlePoll, r.minBackoff))
	}
}

func (r *Runner) due() []*task {
	now := time.Now()
	r.mu.Lock()
	defer r.mu.Unlock()
	var due []*task
	for _, tasks := range r.tasks {
		for _, t := range tasks {
			if t.state != Done && !now.Before(t.next) {
				due = append(due, t)
			}
		}
	}
	return due
}

func (r *Runner) try(ctx context.Context, t *task) {
	actx, cancel := context.WithTimeout(ctx, actionTimeout)
	err := t.delister.Delist(actx, t.provider)
	cancel()
	r.mu.Lock()
	defer r.mu.Unlock()
	if err == nil {
		t.state, t.err = Done, ""
		r.log.Info("delisting action done", "provider", t.provider, "action", t.delister.Name())
		return
	}
	if ctx.Err() != nil {
		return
	}
	t.failures++
	backoff := r.maxBackoff
	if t.failures < 6 {
		backoff = min(r.minBackoff<<(t.failures-1), r.maxBackoff)
	}
	t.state, t.err, t.next = Failed, clip(err.Error()), time.Now().Add(backoff)
	r.log.Error("delisting action failed", "provider", t.provider, "action", t.delister.Name(),
		"failures", t.failures, "retry_in", backoff.String(), "err", t.err)
}

func clip(s string) string {
	const limit = 512
	if len(s) > limit {
		return s[:limit]
	}
	return s
}
