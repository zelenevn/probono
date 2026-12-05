package store

import (
	"context"
	"errors"
	"fmt"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/zelenevn/probono/backend/auditor/internal/outbox"
)

// OutboxHead implements outbox.Queue: the first row that is not posted.
func (s *Store) OutboxHead(ctx context.Context) (*outbox.Row, error) {
	var (
		row        outbox.Row
		attempt    *string
		validStart *time.Time
	)
	err := s.pool.QueryRow(ctx,
		`SELECT id, key, message, attempt, valid_start FROM outbox WHERE posted_at IS NULL ORDER BY id LIMIT 1`).
		Scan(&row.ID, &row.Key, &row.Message, &attempt, &validStart)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, fmt.Errorf("store: outbox head: %w", err)
	}
	row.Attempt = text(attempt)
	if validStart != nil {
		row.ValidStart = *validStart
	}
	return &row, nil
}

// OutboxAttempt implements outbox.Queue: it saves the transaction ID a row
// is about to be submitted under; an empty one clears it.
func (s *Store) OutboxAttempt(ctx context.Context, id int64, attempt string, validStart time.Time) error {
	var start *time.Time
	if attempt != "" {
		start = &validStart
	}
	_, err := s.pool.Exec(ctx,
		`UPDATE outbox SET attempt = NULLIF($2, ''), valid_start = $3 WHERE id = $1 AND posted_at IS NULL`, id, attempt, start)
	if err != nil {
		return fmt.Errorf("store: outbox attempt: %w", err)
	}
	return nil
}

// OutboxPosted implements outbox.Queue. sequence is the message's number on
// the topic, 0 when it is not known.
func (s *Store) OutboxPosted(ctx context.Context, id int64, sequence uint64) error {
	_, err := s.pool.Exec(ctx,
		`UPDATE outbox SET posted_at = now(), topic_seq = NULLIF($2::bigint, 0) WHERE id = $1 AND posted_at IS NULL`,
		id, int64(sequence))
	if err != nil {
		return fmt.Errorf("store: outbox posted: %w", err)
	}
	return nil
}

// OutboxFailed implements outbox.Queue: it counts a try that did not end in
// a posted message.
func (s *Store) OutboxFailed(ctx context.Context, id int64) error {
	_, err := s.pool.Exec(ctx, `UPDATE outbox SET attempts = attempts + 1 WHERE id = $1`, id)
	if err != nil {
		return fmt.Errorf("store: outbox failed: %w", err)
	}
	return nil
}

// OutboxRow is a message of the auditor with where it is.
type OutboxRow struct {
	ID       int64
	Key      string
	Message  []byte
	Posted   bool
	TopicSeq *int64
	Imported bool
}

// Outbox lists every message, posted or not, in outbox order.
func (s *Store) Outbox(ctx context.Context) ([]OutboxRow, error) {
	rows, err := s.pool.Query(ctx,
		`SELECT id, key, message, posted_at IS NOT NULL, topic_seq, imported FROM outbox ORDER BY id`)
	if err != nil {
		return nil, fmt.Errorf("store: outbox: %w", err)
	}
	out, err := pgx.CollectRows(rows, func(row pgx.CollectableRow) (OutboxRow, error) {
		var r OutboxRow
		err := row.Scan(&r.ID, &r.Key, &r.Message, &r.Posted, &r.TopicSeq, &r.Imported)
		return r, err
	})
	if err != nil {
		return nil, fmt.Errorf("store: outbox: %w", err)
	}
	return out, nil
}

// MessageState says where the message under a key is: queued is true when
// the outbox holds it, posted when it is on the topic.
func (s *Store) MessageState(ctx context.Context, key string) (queued, posted bool, err error) {
	err = s.pool.QueryRow(ctx, `SELECT posted_at IS NOT NULL FROM outbox WHERE key = $1`, key).Scan(&posted)
	if errors.Is(err, pgx.ErrNoRows) {
		return false, false, nil
	}
	if err != nil {
		return false, false, fmt.Errorf("store: message %s: %w", key, err)
	}
	return true, posted, nil
}
