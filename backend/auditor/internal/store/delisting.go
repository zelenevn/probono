package store

import (
	"context"
	"errors"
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
	// Error says why the last try failed, or what a pending action waits
	// for; the action is tried again.
	Error    string
	Attempts int
	// TxHash is the transaction the action sent, when it sends one.
	TxHash string
}

// DueActions lists the actions that are not done and due.
func (s *Store) DueActions(ctx context.Context) ([]Action, error) {
	return s.actions(ctx,
		`SELECT provider, action, state, COALESCE(error, ''), attempts, COALESCE(tx_hash, '') FROM delisting_actions
		 WHERE state <> 'done' AND due_at <= now() ORDER BY provider, action`)
}

// Actions lists a provider's actions by name.
func (s *Store) Actions(ctx context.Context, provider string) ([]Action, error) {
	return s.actions(ctx,
		`SELECT provider, action, state, COALESCE(error, ''), attempts, COALESCE(tx_hash, '') FROM delisting_actions
		 WHERE provider = $1 ORDER BY action`, provider)
}

func (s *Store) actions(ctx context.Context, query string, args ...any) ([]Action, error) {
	rows, err := s.pool.Query(ctx, query, args...)
	if err != nil {
		return nil, fmt.Errorf("store: delisting actions: %w", err)
	}
	actions, err := pgx.CollectRows(rows, func(row pgx.CollectableRow) (Action, error) {
		var a Action
		err := row.Scan(&a.Provider, &a.Action, &a.State, &a.Error, &a.Attempts, &a.TxHash)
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

// ActionWaiting records that an action is under way and what it waits for:
// it stays pending, without a failure counted, and is looked at again after
// the wait.
func (s *Store) ActionWaiting(ctx context.Context, provider, action, note string, wait time.Duration) error {
	_, err := s.pool.Exec(ctx,
		`UPDATE delisting_actions
		 SET state = 'pending', error = $3, due_at = now() + make_interval(secs => $4), updated_at = now()
		 WHERE provider = $1 AND action = $2`,
		provider, action, note, wait.Seconds())
	if err != nil {
		return fmt.Errorf("store: delisting action: %w", err)
	}
	return nil
}

// ActionTx is the transaction an action has in flight: its hash and when it
// was saved. The hash is empty when there is none.
func (s *Store) ActionTx(ctx context.Context, provider, action string) (hash string, sentAt time.Time, err error) {
	var storedHash *string
	var storedAt *time.Time
	err = s.pool.QueryRow(ctx,
		`SELECT tx_hash, tx_sent_at FROM delisting_actions WHERE provider = $1 AND action = $2`, provider, action).
		Scan(&storedHash, &storedAt)
	if errors.Is(err, pgx.ErrNoRows) || (err == nil && storedHash == nil) {
		return "", time.Time{}, nil
	}
	if err != nil {
		return "", time.Time{}, fmt.Errorf("store: delisting action: %w", err)
	}
	return *storedHash, *storedAt, nil
}

// SaveActionTx records the transaction an action is about to send. It is
// called before the transaction leaves, and fails when the action has no
// row: a transaction nobody would look up again must not be sent.
func (s *Store) SaveActionTx(ctx context.Context, provider, action, hash string) error {
	tag, err := s.pool.Exec(ctx,
		`UPDATE delisting_actions SET tx_hash = $3, tx_sent_at = now(), updated_at = now() WHERE provider = $1 AND action = $2`,
		provider, action, hash)
	if err != nil {
		return fmt.Errorf("store: delisting action: %w", err)
	}
	if tag.RowsAffected() != 1 {
		return fmt.Errorf("store: there is no %s action for %s to save a transaction on", action, provider)
	}
	return nil
}

// ClearActionTx forgets an action's transaction: it reverted, was refused or
// is lost, and another may be sent.
func (s *Store) ClearActionTx(ctx context.Context, provider, action string) error {
	_, err := s.pool.Exec(ctx,
		`UPDATE delisting_actions SET tx_hash = NULL, tx_sent_at = NULL, updated_at = now() WHERE provider = $1 AND action = $2`,
		provider, action)
	if err != nil {
		return fmt.Errorf("store: delisting action: %w", err)
	}
	return nil
}
