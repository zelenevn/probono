package store

import (
	"context"
	"fmt"
	"sort"

	"github.com/jackc/pgx/v5"

	"github.com/zelenevn/probono/backend/auditor/rating"
	"github.com/zelenevn/probono/packages/shared"
)

// Correction is a provider whose stored standing was not what the topic
// gives.
type Correction struct {
	Provider string
	Had      rating.Standing
	Now      rating.Standing
}

// Reconciliation is what a start found when it compared the database with
// the topic.
type Reconciliation struct {
	// OnTopic counts the auditor's audit.result and provider.delisted
	// messages on the topic, the first per key.
	OnTopic int
	// Imported counts those the database did not have: a replaced database.
	Imported int
	// Queued counts the outbox rows the topic does not show yet.
	Queued int
	// Corrections lists the providers whose row had to be changed.
	Corrections []Correction
}

// Reconcile brings the database in line with the receipt log, in one
// transaction. topic is the whole log as shared.ReadTopic read it from
// sequence 1; only the messages paid for by account count, because the
// topic is open.
//
// It imports the auditor's audit.result and provider.delisted messages the
// outbox does not have, as posted rows, so "once per payment" survives a
// replaced database. It marks queued rows the topic already shows as posted.
// It works every provider's standing out again by replaying the topic's
// messages in order, the first per key only, and then the outbox rows the
// topic does not show, in outbox order, and stores it: the topic is the
// public truth. A provider the replay delists gets its provider.delisted
// queued if it has none, and its delisting actions.
func (s *Store) Reconcile(ctx context.Context, account string, topic []shared.TopicMessage, actions []string) (Reconciliation, error) {
	var report Reconciliation
	err := s.inTx(ctx, "reconcile", func(tx pgx.Tx) error {
		report = Reconciliation{}
		table := rating.NewTable()
		announced := make(map[string]bool)
		count := func(message shared.Message) {
			switch m := message.(type) {
			case shared.AuditResult:
				table.Apply(m.Provider, m.Verdict, m.TxID)
			case shared.ProviderDelisted:
				table.Delist(m.Provider, m.Reason)
				announced[m.Provider] = true
			}
		}

		seen := make(map[string]bool)
		for _, m := range topic {
			if m.Payer != account {
				continue
			}
			var key string
			switch message := m.Message.(type) {
			case shared.AuditResult:
				key = ResultKey(message.TxID)
			case shared.ProviderDelisted:
				key = DelistedKey(message.Provider)
			default:
				continue
			}
			if seen[key] {
				continue
			}
			seen[key] = true
			report.OnTopic++
			raw, err := shared.EncodeMessage(m.Message)
			if err != nil {
				return fmt.Errorf("topic message %d: %w", m.SequenceNumber, err)
			}
			// What the topic shows stands, also against a queued message
			// with other bytes under the same key.
			var inserted bool
			if err := tx.QueryRow(ctx,
				`INSERT INTO outbox (key, message, posted_at, topic_seq, imported) VALUES ($1, $2, now(), $3, TRUE)
				 ON CONFLICT (key) DO UPDATE
				 SET message = EXCLUDED.message, posted_at = COALESCE(outbox.posted_at, now()), topic_seq = EXCLUDED.topic_seq
				 RETURNING (xmax = 0)`,
				key, raw, m.SequenceNumber).Scan(&inserted); err != nil {
				return fmt.Errorf("topic message %d: %w", m.SequenceNumber, err)
			}
			if inserted {
				report.Imported++
			}
			count(m.Message)
		}

		// Then what the topic does not show: queued rows, and rows posted so
		// recently that the Mirror Node did not have them yet.
		rows, err := tx.Query(ctx, `SELECT key, message FROM outbox ORDER BY id`)
		if err != nil {
			return err
		}
		type row struct {
			key     string
			message []byte
		}
		queued, err := pgx.CollectRows(rows, func(r pgx.CollectableRow) (row, error) {
			var q row
			err := r.Scan(&q.key, &q.message)
			return q, err
		})
		if err != nil {
			return err
		}
		for _, q := range queued {
			if seen[q.key] {
				continue
			}
			message, err := shared.DecodeMessage(q.message)
			if err != nil {
				return fmt.Errorf("the outbox's message for %s is not valid: %w", q.key, err)
			}
			report.Queued++
			count(message)
		}

		// Store the standings, and say where they differed.
		stored := make(map[string]rating.Standing)
		rows, err = tx.Query(ctx,
			`SELECT name, score, passes, fails, delisted, COALESCE(delisted_reason, '') FROM providers FOR UPDATE`)
		if err != nil {
			return err
		}
		var name string
		var had rating.Standing
		if _, err := pgx.ForEachRow(rows, []any{&name, &had.Score, &had.Passes, &had.Fails, &had.Delisted, &had.Reason}, func() error {
			stored[name] = had
			return nil
		}); err != nil {
			return err
		}
		names := table.Providers()
		for name := range stored {
			names = append(names, name)
		}
		sort.Strings(names)
		done := make(map[string]bool)
		for _, name := range names {
			if done[name] {
				continue
			}
			done[name] = true
			now := table.Get(name)
			if len(now.Reason) > maxReason {
				now.Reason = now.Reason[:maxReason]
			}
			had, known := stored[name]
			if !known {
				had = rating.Standing{Score: rating.Start}
			}
			if had != now {
				report.Corrections = append(report.Corrections, Correction{Provider: name, Had: had, Now: now})
			}
			if _, err := tx.Exec(ctx,
				`INSERT INTO providers (name, score, passes, fails, delisted, delisted_reason)
				 VALUES ($1, $2, $3, $4, $5, NULLIF($6, ''))
				 ON CONFLICT (name) DO UPDATE
				 SET score = EXCLUDED.score, passes = EXCLUDED.passes, fails = EXCLUDED.fails,
				     delisted = EXCLUDED.delisted, delisted_reason = EXCLUDED.delisted_reason`,
				name, now.Score, now.Passes, now.Fails, now.Delisted, now.Reason); err != nil {
				return err
			}
			if !now.Delisted {
				continue
			}
			// The auditor stopped between a fail and its provider.delisted,
			// or the database is new: make up for it.
			if !announced[name] {
				if err := delist(ctx, tx, name, now.Reason, actions); err != nil {
					return err
				}
				continue
			}
			if err := addActions(ctx, tx, name, actions); err != nil {
				return err
			}
		}
		return nil
	})
	if err != nil {
		return Reconciliation{}, err
	}
	return report, nil
}
