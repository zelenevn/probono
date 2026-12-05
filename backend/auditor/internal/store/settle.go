package store

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"

	"github.com/jackc/pgx/v5"

	"github.com/zelenevn/probono/backend/auditor/rating"
	"github.com/zelenevn/probono/packages/shared"
)

// Method is the audit.result method of this auditor: the request is run
// again with the same seed and the answers must match.
const Method = "rerun-seed-match"

// maxReason is the longest reason a provider.delisted may carry.
const maxReason = 120

// Unsettled lists the results that wait to be settled, in the order they
// were stored.
func (s *Store) Unsettled(ctx context.Context, limit int) ([]int64, error) {
	rows, err := s.pool.Query(ctx, `SELECT id FROM results WHERE settled_at IS NULL ORDER BY id LIMIT $1`, limit)
	if err != nil {
		return nil, fmt.Errorf("store: unsettled: %w", err)
	}
	ids, err := pgx.CollectRows(rows, pgx.RowTo[int64])
	if err != nil {
		return nil, fmt.Errorf("store: unsettled: %w", err)
	}
	return ids, nil
}

// Settlement is what settling one result did.
type Settlement struct {
	TxID     string
	Provider string
	// Ignored: the audit already had its verdict, or the result was settled
	// before; nothing changed but the result's own row.
	Ignored bool
	Verdict string
	// Similarity is the better of the runs', per mille.
	Similarity int
	// Score is the provider's score after the verdict.
	Score int
	// Delisted: this verdict delisted the provider.
	Delisted bool
}

func (s *Store) fail(step string) error {
	if s.failpoint == nil {
		return nil
	}
	return s.failpoint(step)
}

// Settle turns one result into a verdict, in one transaction: it locks the
// provider's row, works the verdict out from the runs' hashes, applies the
// rating rule, writes the verdict to the audit and appends the audit.result
// to the outbox. If the score just fell below the threshold and the provider
// is not delisted, it marks it delisted, appends the provider.delisted and
// creates one delisting action per name in actions. Then it marks the result
// settled. Either all of that is stored or none of it.
//
// The verdict is the auditor's: pass when any run's hash is the receipt's
// resHash, else fail. A second result for an audit that has its verdict is
// ignored, so settling is idempotent by payment.
func (s *Store) Settle(ctx context.Context, resultID int64, actions []string) (Settlement, error) {
	var out Settlement
	err := s.inTx(ctx, fmt.Sprintf("settle result %d", resultID), func(tx pgx.Tx) error {
		out = Settlement{}
		var (
			auditID       int64
			state         string
			resHash       string
			facts         []byte
			metric        string
			alreadyDone   bool
			storedVerdict *string
		)
		err := tx.QueryRow(ctx,
			`SELECT a.id, a.tx_id, a.provider, a.state, a.res_hash, a.verdict, r.runs, r.metric, r.settled_at IS NOT NULL
			 FROM results r JOIN audits a ON a.id = r.audit_id
			 WHERE r.id = $1
			 FOR UPDATE OF r, a`, resultID).
			Scan(&auditID, &out.TxID, &out.Provider, &state, &resHash, &storedVerdict, &facts, &metric, &alreadyDone)
		if err != nil {
			return err
		}
		if alreadyDone {
			out.Ignored = true
			return nil
		}
		if state == "settled" {
			out.Ignored, out.Verdict = true, text(storedVerdict)
			_, err := tx.Exec(ctx, `UPDATE results SET settled_at = now(), outcome = 'ignored' WHERE id = $1`, resultID)
			return err
		}

		var provider Provider
		if err := tx.QueryRow(ctx,
			`SELECT score, passes, fails, delisted FROM providers WHERE name = $1 FOR NO KEY UPDATE`, out.Provider).
			Scan(&provider.Score, &provider.Passes, &provider.Fails, &provider.Delisted); err != nil {
			return fmt.Errorf("provider %s: %w", out.Provider, err)
		}

		var reported []RunFact
		if err := json.Unmarshal(facts, &reported); err != nil || len(reported) == 0 {
			return errors.New("the result's runs cannot be read")
		}
		runs := make([]Run, len(reported))
		out.Verdict = rating.Fail
		for i, run := range reported {
			runs[i] = Run{Match: run.ResHash == resHash, Similarity: run.Similarity, ResHash: run.ResHash}
			if runs[i].Match {
				out.Verdict = rating.Pass
			}
			if i == 0 || run.Similarity > out.Similarity {
				out.Similarity = run.Similarity
			}
		}

		message, err := shared.EncodeMessage(shared.AuditResult{
			V: 1, Type: "audit.result", TxID: out.TxID, Provider: out.Provider, Verdict: out.Verdict, Method: Method,
		})
		if err != nil {
			return err
		}
		tag, err := tx.Exec(ctx,
			`INSERT INTO outbox (key, message) VALUES ($1, $2) ON CONFLICT (key) DO NOTHING`, ResultKey(out.TxID), message)
		if err != nil {
			return err
		}
		if err := s.fail("after outbox"); err != nil {
			return err
		}
		if tag.RowsAffected() == 0 {
			// The payment already has its audit.result, counted when it was
			// written or imported: that verdict stands and the score stays.
			if out.Verdict, err = queuedVerdict(ctx, tx, out.TxID); err != nil {
				return err
			}
			out.Score = provider.Score
		} else {
			out.Score = rating.Next(provider.Score, out.Verdict)
			passes, fails := provider.Passes, provider.Fails
			if out.Verdict == rating.Pass {
				passes++
			} else {
				fails++
			}
			if _, err := tx.Exec(ctx,
				`UPDATE providers SET score = $2, passes = $3, fails = $4 WHERE name = $1`,
				out.Provider, out.Score, passes, fails); err != nil {
				return err
			}
			if err := s.fail("after score"); err != nil {
				return err
			}
			if rating.Delists(out.Score) && !provider.Delisted {
				out.Delisted = true
				if err := delist(ctx, tx, out.Provider, rating.Reason(out.Score, out.TxID), actions); err != nil {
					return err
				}
			}
		}

		stored, err := json.Marshal(runs)
		if err != nil {
			return err
		}
		if _, err := tx.Exec(ctx,
			`UPDATE audits SET state = 'settled', verdict = $2, similarity = $3, metric = $4, runs = $5, settled_at = now()
			 WHERE id = $1`,
			auditID, out.Verdict, out.Similarity, metric, stored); err != nil {
			return err
		}
		if err := s.fail("after audit"); err != nil {
			return err
		}
		_, err = tx.Exec(ctx, `UPDATE results SET settled_at = now(), outcome = 'settled' WHERE id = $1`, resultID)
		return err
	})
	if err != nil {
		return Settlement{}, err
	}
	return out, nil
}

// queuedVerdict reads the verdict of the audit.result the outbox holds for a
// payment.
func queuedVerdict(ctx context.Context, tx pgx.Tx, txID string) (string, error) {
	var raw []byte
	if err := tx.QueryRow(ctx, `SELECT message FROM outbox WHERE key = $1`, ResultKey(txID)).Scan(&raw); err != nil {
		return "", err
	}
	message, err := shared.DecodeMessage(raw)
	if err != nil {
		return "", fmt.Errorf("the outbox's message for %s is not valid: %w", txID, err)
	}
	result, ok := message.(shared.AuditResult)
	if !ok {
		return "", fmt.Errorf("the outbox's message for %s is a %s", txID, message.MessageType())
	}
	return result.Verdict, nil
}

// delist marks the provider delisted, appends its provider.delisted to the
// outbox unless it has one, and creates its delisting actions.
func delist(ctx context.Context, tx pgx.Tx, provider, reason string, actions []string) error {
	if len(reason) > maxReason {
		reason = reason[:maxReason]
	}
	if _, err := tx.Exec(ctx,
		`UPDATE providers SET delisted = TRUE, delisted_reason = COALESCE(delisted_reason, $2) WHERE name = $1`,
		provider, reason); err != nil {
		return err
	}
	message, err := shared.EncodeMessage(shared.ProviderDelisted{V: 1, Type: "provider.delisted", Provider: provider, Reason: reason})
	if err != nil {
		return err
	}
	if _, err := tx.Exec(ctx,
		`INSERT INTO outbox (key, message) VALUES ($1, $2) ON CONFLICT (key) DO NOTHING`, DelistedKey(provider), message); err != nil {
		return err
	}
	return addActions(ctx, tx, provider, actions)
}

func addActions(ctx context.Context, tx pgx.Tx, provider string, actions []string) error {
	for _, action := range actions {
		if _, err := tx.Exec(ctx,
			`INSERT INTO delisting_actions (provider, action) VALUES ($1, $2) ON CONFLICT (provider, action) DO NOTHING`,
			provider, action); err != nil {
			return err
		}
	}
	return nil
}
