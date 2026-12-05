// Package delist carries out what follows a provider's delisting outside the
// receipt log: today, marking it in the policy signer's stand-in name file.
package delist

import (
	"context"
	"errors"
	"log/slog"
	"time"

	"github.com/zelenevn/probono/backend/auditor/internal/store"
)

// Delister is one place a delisting has to reach. Delist must be safe to
// repeat: it is called again after a failure.
//
// The ENS delister (the provider's status record on Sepolia) is not built;
// it is one more implementation of this interface.
type Delister interface {
	// Name identifies the action in the database and in GET /providers.
	Name() string
	Delist(ctx context.Context, provider string) error
}

// Slow is a Delister whose failures can last hours, such as a missing role
// or an empty wallet: its retries back off further than the runner's own.
type Slow interface {
	// MaxBackoff is the longest wait between two tries.
	MaxBackoff() time.Duration
}

// Waiting is the error of a Delist that is under way and not done yet: a
// transaction is sent and not mined. The action stays pending, no failure
// is counted, and it is looked at again soon.
type Waiting struct {
	// For says what is waited for.
	For string
}

func (w *Waiting) Error() string { return w.For }

// Actions is the table of delisting actions. The auditor creates an action's
// row in the transaction that delists the provider.
type Actions interface {
	DueActions(ctx context.Context) ([]store.Action, error)
	ActionSucceeded(ctx context.Context, provider, action string) error
	ActionFailed(ctx context.Context, provider, action, reason string, backoff time.Duration) error
	ActionWaiting(ctx context.Context, provider, action, note string, wait time.Duration) error
}

const (
	actionTimeout = 30 * time.Second
	tableTimeout  = 15 * time.Second
)

// Runner runs every due action until it succeeds.
type Runner struct {
	delisters  map[string]Delister
	names      []string
	actions    Actions
	log        *slog.Logger
	poll       time.Duration
	minBackoff time.Duration
	maxBackoff time.Duration
}

// NewRunner returns a runner that looks for due actions every poll, waits
// minBackoff after a first failure and twice as long after each further one,
// up to maxBackoff.
func NewRunner(delisters []Delister, actions Actions, log *slog.Logger, poll, minBackoff, maxBackoff time.Duration) *Runner {
	r := &Runner{
		delisters: make(map[string]Delister), actions: actions, log: log,
		poll: poll, minBackoff: minBackoff, maxBackoff: maxBackoff,
	}
	for _, d := range delisters {
		r.delisters[d.Name()] = d
		r.names = append(r.names, d.Name())
	}
	return r
}

// Names lists the configured actions: the rows a delisting creates.
func (r *Runner) Names() []string {
	return r.names
}

// Run works on the actions until ctx ends.
func (r *Runner) Run(ctx context.Context) {
	timer := time.NewTimer(0)
	defer timer.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-timer.C:
		}
		r.pass(ctx)
		timer.Reset(r.poll)
	}
}

func (r *Runner) pass(ctx context.Context) {
	tctx, cancel := context.WithTimeout(ctx, tableTimeout)
	due, err := r.actions.DueActions(tctx)
	cancel()
	if err != nil {
		if ctx.Err() == nil {
			r.log.Error("the delisting actions could not be read", "err", clip(err.Error()))
		}
		return
	}
	for _, action := range due {
		if ctx.Err() != nil {
			return
		}
		// An action of an earlier configuration: it waits until its delister
		// is configured again.
		delister, configured := r.delisters[action.Action]
		if !configured {
			continue
		}
		r.try(ctx, delister, action)
	}
}

func (r *Runner) try(ctx context.Context, delister Delister, action store.Action) {
	actx, cancel := context.WithTimeout(ctx, actionTimeout)
	err := delister.Delist(actx, action.Provider)
	cancel()
	if err != nil && ctx.Err() != nil {
		return
	}
	// The outcome is recorded whatever happens to ctx now.
	tctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), tableTimeout)
	defer cancel()
	if err == nil {
		if err := r.actions.ActionSucceeded(tctx, action.Provider, action.Action); err != nil {
			r.log.Error("the delisting action is done but could not be recorded", "provider", action.Provider,
				"action", action.Action, "err", clip(err.Error()))
			return
		}
		r.log.Info("delisting action done", "provider", action.Provider, "action", action.Action)
		return
	}
	var waiting *Waiting
	if errors.As(err, &waiting) {
		r.log.Info("delisting action under way", "provider", action.Provider, "action", action.Action, "waiting_for", clip(waiting.For))
		if err := r.actions.ActionWaiting(tctx, action.Provider, action.Action, clip(waiting.For), r.minBackoff); err != nil {
			r.log.Error("the waiting delisting action could not be recorded", "provider", action.Provider,
				"action", action.Action, "err", clip(err.Error()))
		}
		return
	}
	failures := action.Attempts + 1
	longest := r.maxBackoff
	if slow, ok := delister.(Slow); ok {
		longest = max(longest, slow.MaxBackoff())
	}
	// Twice as long after each failure, up to the longest.
	backoff := r.minBackoff
	for i := 1; i < failures && backoff < longest; i++ {
		backoff *= 2
	}
	backoff = min(backoff, longest)
	r.log.Error("delisting action failed", "provider", action.Provider, "action", action.Action,
		"failures", failures, "retry_in", backoff.String(), "err", clip(err.Error()))
	if err := r.actions.ActionFailed(tctx, action.Provider, action.Action, clip(err.Error()), backoff); err != nil {
		r.log.Error("the failed delisting action could not be recorded", "provider", action.Provider,
			"action", action.Action, "err", clip(err.Error()))
	}
}

func clip(s string) string {
	const limit = 512
	if len(s) > limit {
		return s[:limit]
	}
	return s
}
