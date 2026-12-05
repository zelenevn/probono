package store

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"time"

	"github.com/jackc/pgx/v5"
)

// The states of an audit, as the API shows them. The first two are worked
// out from the audit's job, the last two from its outbox row.
const (
	// Accepted: stored and waiting for a worker.
	Accepted = "accepted"
	// Running: a worker holds the job, or its result waits to be settled.
	Running = "running"
	// Settled: the verdict is in and its audit.result is in the outbox.
	Settled = "settled"
	// Posted: the audit.result is on the topic.
	Posted = "posted"
)

// ResultKey is the outbox key of a payment's audit.result.
func ResultKey(txID string) string { return "audit.result:" + txID }

// DelistedKey is the outbox key of a provider's provider.delisted.
func DelistedKey(provider string) string { return "provider.delisted:" + provider }

// Provider is one provider's row.
type Provider struct {
	Name       string
	Account    string
	Registered bool
	Score      int
	Passes     int
	Fails      int
	Delisted   bool
	Reason     string
}

// SyncProviders makes the providers table follow the registry file: every
// provider of the file is there with its account. A provider that is no
// longer in the file keeps its row and its history.
func (s *Store) SyncProviders(ctx context.Context, accounts map[string]string) error {
	return s.inTx(ctx, "sync providers", func(tx pgx.Tx) error {
		if _, err := tx.Exec(ctx, `UPDATE providers SET registered = FALSE WHERE registered`); err != nil {
			return err
		}
		for name, account := range accounts {
			if _, err := tx.Exec(ctx,
				`INSERT INTO providers (name, account, registered) VALUES ($1, $2, TRUE)
				 ON CONFLICT (name) DO UPDATE SET account = EXCLUDED.account, registered = TRUE`,
				name, account); err != nil {
				return err
			}
		}
		return nil
	})
}

// NewAudit is an audit that passed the acceptance checks.
type NewAudit struct {
	TxID      string
	Provider  string
	Payee     string
	GrantID   string
	Model     string
	ModelHash string
	// Request is the canonical inference request; Response the provider's
	// answer; Receipt the canonical usage.receipt.
	Request  []byte
	Response []byte
	Receipt  []byte
	// ResHash is the receipt's resHash.
	ResHash string
}

// Why AddAudit stored nothing.
var (
	// ErrDelisted: the provider is delisted.
	ErrDelisted = errors.New("store: the provider is delisted")
	// ErrAudited: the payment has an audit.result but no audit, as after a
	// replaced database.
	ErrAudited = errors.New("store: the payment already has an audit.result")
)

// AddAudit stores an audit and its job in one transaction. created is false
// when the payment already has an audit; nothing is written then.
func (s *Store) AddAudit(ctx context.Context, a NewAudit) (created bool, err error) {
	err = s.inTx(ctx, "add audit", func(tx pgx.Tx) error {
		created = false
		var exists bool
		if err := tx.QueryRow(ctx, `SELECT EXISTS (SELECT 1 FROM audits WHERE tx_id = $1)`, a.TxID).Scan(&exists); err != nil {
			return err
		}
		if exists {
			return nil
		}
		if err := tx.QueryRow(ctx, `SELECT EXISTS (SELECT 1 FROM outbox WHERE key = $1)`, ResultKey(a.TxID)).Scan(&exists); err != nil {
			return err
		}
		if exists {
			return ErrAudited
		}
		// The share lock keeps a settle, which locks the row for update, from
		// delisting the provider between this check and the insert.
		var delisted bool
		if err := tx.QueryRow(ctx, `SELECT delisted FROM providers WHERE name = $1 FOR SHARE`, a.Provider).Scan(&delisted); err != nil {
			return fmt.Errorf("provider %s: %w", a.Provider, err)
		}
		if delisted {
			return ErrDelisted
		}
		var id int64
		err := tx.QueryRow(ctx,
			`INSERT INTO audits (tx_id, provider, payee, grant_id, model, model_hash, request, response, receipt, res_hash)
			 VALUES ($1, $2, $3, NULLIF($4, ''), $5, $6, $7, $8, $9, $10)
			 ON CONFLICT (tx_id) DO NOTHING RETURNING id`,
			a.TxID, a.Provider, a.Payee, a.GrantID, a.Model, a.ModelHash, a.Request, a.Response, a.Receipt, a.ResHash).Scan(&id)
		if errors.Is(err, pgx.ErrNoRows) {
			// Another request stored it between the check and the insert.
			return nil
		}
		if err != nil {
			return err
		}
		if _, err := tx.Exec(ctx, `INSERT INTO jobs (audit_id, model_hash) VALUES ($1, $2)`, id, a.ModelHash); err != nil {
			return err
		}
		created = true
		return nil
	})
	return created, err
}

// Run is one reference run as an audit shows it.
type Run struct {
	// Match: the reference answer has the receipt's response hash. Worked
	// out by the auditor, not reported by the worker.
	Match      bool   `json:"match"`
	Similarity int    `json:"similarity"`
	ResHash    string `json:"resHash"`
}

// Audit is an audit without the lab's text.
type Audit struct {
	ID        int64
	TxID      string
	Provider  string
	Model     string
	ModelHash string
	GrantID   string
	// State is one of Accepted, Running, Settled and Posted.
	State      string
	Verdict    string
	Similarity *int
	Metric     string
	Runs       []Run
	AcceptedAt time.Time
	SettledAt  *time.Time
	// TopicSequence is the audit.result's sequence number on the topic,
	// when it is posted and the number is known.
	TopicSequence *int64
	// Worker is the worker that holds the job, when one does.
	Worker string
	// Attempts counts the tries that failed on a worker's side; LastError
	// is the last of them.
	Attempts  int
	LastError string
}

// Audit finds an audit by its payment.
func (s *Store) Audit(ctx context.Context, txID string) (Audit, bool, error) {
	var (
		a                                    Audit
		grantID, verdict, metric             *string
		runs                                 []byte
		jobState                             string
		claimedBy, lastError                 *string
		leaseLive, hasMessage, messagePosted bool
	)
	err := s.pool.QueryRow(ctx,
		`SELECT a.id, a.tx_id, a.provider, a.model, a.model_hash, a.grant_id, a.state, a.verdict, a.similarity,
		        a.metric, a.runs, a.accepted_at, a.settled_at,
		        j.state, j.claimed_by, COALESCE(j.lease_until >= now(), FALSE), j.attempts, j.last_error,
		        o.id IS NOT NULL, o.posted_at IS NOT NULL, o.topic_seq
		 FROM audits a
		 JOIN jobs j ON j.audit_id = a.id
		 LEFT JOIN outbox o ON o.key = 'audit.result:' || a.tx_id
		 WHERE a.tx_id = $1`, txID).Scan(
		&a.ID, &a.TxID, &a.Provider, &a.Model, &a.ModelHash, &grantID, &a.State, &verdict, &a.Similarity,
		&metric, &runs, &a.AcceptedAt, &a.SettledAt,
		&jobState, &claimedBy, &leaseLive, &a.Attempts, &lastError,
		&hasMessage, &messagePosted, &a.TopicSequence)
	if errors.Is(err, pgx.ErrNoRows) {
		return Audit{}, false, nil
	}
	if err != nil {
		return Audit{}, false, fmt.Errorf("store: audit %s: %w", txID, err)
	}
	a.GrantID, a.Verdict, a.Metric, a.LastError = text(grantID), text(verdict), text(metric), text(lastError)
	if runs != nil {
		if err := json.Unmarshal(runs, &a.Runs); err != nil {
			return Audit{}, false, fmt.Errorf("store: audit %s: runs: %w", txID, err)
		}
	}
	switch {
	case a.State == "settled" && hasMessage && messagePosted:
		a.State = Posted
	case a.State == "settled":
		a.State = Settled
	case jobState == "done" || (jobState == "claimed" && leaseLive):
		a.State = Running
		a.Worker = text(claimedBy)
	default:
		a.State = Accepted
	}
	if a.State != Posted {
		a.TopicSequence = nil
	}
	return a, true, nil
}

func text(s *string) string {
	if s == nil {
		return ""
	}
	return *s
}

// Providers lists the registered providers by name.
func (s *Store) Providers(ctx context.Context) ([]Provider, error) {
	rows, err := s.pool.Query(ctx,
		`SELECT name, COALESCE(account, ''), registered, score, passes, fails, delisted, COALESCE(delisted_reason, '')
		 FROM providers WHERE registered ORDER BY name`)
	if err != nil {
		return nil, fmt.Errorf("store: providers: %w", err)
	}
	providers, err := pgx.CollectRows(rows, func(row pgx.CollectableRow) (Provider, error) {
		var p Provider
		err := row.Scan(&p.Name, &p.Account, &p.Registered, &p.Score, &p.Passes, &p.Fails, &p.Delisted, &p.Reason)
		return p, err
	})
	if err != nil {
		return nil, fmt.Errorf("store: providers: %w", err)
	}
	return providers, nil
}

// Provider is one provider's row; ok is false when there is none.
func (s *Store) Provider(ctx context.Context, name string) (Provider, bool, error) {
	var p Provider
	err := s.pool.QueryRow(ctx,
		`SELECT name, COALESCE(account, ''), registered, score, passes, fails, delisted, COALESCE(delisted_reason, '')
		 FROM providers WHERE name = $1`, name).
		Scan(&p.Name, &p.Account, &p.Registered, &p.Score, &p.Passes, &p.Fails, &p.Delisted, &p.Reason)
	if errors.Is(err, pgx.ErrNoRows) {
		return Provider{}, false, nil
	}
	if err != nil {
		return Provider{}, false, fmt.Errorf("store: provider %s: %w", name, err)
	}
	return p, true, nil
}

// Stats is what /healthz shows.
type Stats struct {
	// Unsettled counts the audits without a verdict.
	Unsettled int
	// Unposted counts the outbox rows not on the topic.
	Unposted int
}

func (s *Store) Stats(ctx context.Context) (Stats, error) {
	var st Stats
	err := s.pool.QueryRow(ctx,
		`SELECT (SELECT count(*) FROM audits WHERE state = 'accepted'),
		        (SELECT count(*) FROM outbox WHERE posted_at IS NULL)`).Scan(&st.Unsettled, &st.Unposted)
	if err != nil {
		return Stats{}, fmt.Errorf("store: stats: %w", err)
	}
	return st, nil
}
