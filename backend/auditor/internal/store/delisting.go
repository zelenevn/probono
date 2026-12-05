package store

import (
	"context"
	"fmt"
	"time"

	"github.com/jackc/pgx/v5"
)

// The states of a delisting action.
const (
	ActionPending = "pending"
	ActionDone    = "done"
	ActionFailed  = "failed"
)

// Action is where one delisting action stands for one provider.
type Action struct {
	Provider string
	Action   string
	State    string
	// Error says why the last try failed; the action is tried again.
	Error    string
	Attempts int
}

// DueActions lists the actions that are not done and due.
func (s *Store) DueActions(ctx context.Context) ([]Action, error) {
	return s.actions(ctx,
		`SELECT provider, action, state, COALESCE(error, ''), attempts FROM delisting_actions
		 WHERE state <> 'done' AND due_at <= now() ORDER BY provider, action`)
}

// Actions lists a provider's actions by name.
func (s *Store) Actions(ctx context.Context, provider string) ([]Action, error) {
	return s.actions(ctx,
		`SELECT provider, action, state, COALESCE(error, ''), attempts FROM delisting_actions
		 WHERE provider = $1 ORDER BY action`, provider)
}

func (s *Store) actions(ctx context.Context, query string, args ...any) ([]Action, error) {
	rows, err := s.pool.Query(ctx, query, args...)
	if err != nil {
		return nil, fmt.Errorf("store: delisting actions: %w", err)
	}
	actions, err := pgx.CollectRows(rows, func(row pgx.CollectableRow) (Action, error) {
		var a Action
		err := row.Scan(&a.Provider, &a.Action, &a.State, &a.Error, &a.Attempts)
		return a, err
	})
	if err != nil {
		return nil, fmt.Errorf("store: delisting actions: %w", err)
	}
	return actions, nil
}

// ActionSucceeded marks an action done.
func (s *Store) ActionSucceeded(ctx context.Context, provider, action string) error {
	_, err := s.pool.Exec(ctx,
		`UPDATE delisting_actions SET state = 'done', error = NULL, updated_at = now() WHERE provider = $1 AND action = $2`,
		provider, action)
	if err != nil {
		return fmt.Errorf("store: delisting action: %w", err)
	}
	return nil
}

// ActionFailed records a failed try; the action is due again after the
// backoff.
func (s *Store) ActionFailed(ctx context.Context, provider, action, reason string, backoff time.Duration) error {
	_, err := s.pool.Exec(ctx,
		`UPDATE delisting_actions
		 SET state = 'failed', error = $3, attempts = attempts + 1, due_at = now() + make_interval(secs => $4), updated_at = now()
		 WHERE provider = $1 AND action = $2`,
		provider, action, reason, backoff.Seconds())
	if err != nil {
		return fmt.Errorf("store: delisting action: %w", err)
	}
	return nil
}
