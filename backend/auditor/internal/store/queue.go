package store

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"regexp"
	"time"

	"github.com/jackc/pgx/v5"
)

// Job is a claimed job: what a worker needs to run the audit.
type Job struct {
	AuditID   int64
	TxID      string
	ModelHash string
	// Request is the canonical inference request; Response the provider's
	// answer, for the similarity.
	Request  []byte
	Response []byte
	// ResHash is the receipt's resHash: a first run that gives it needs no
	// second.
	ResHash string
	// Attempts counts the earlier tries that failed on a worker's side.
	Attempts int
}

// Claim gives the worker the oldest job among its model hashes that is ready
// and due, or claimed under a lease that ran out, and nil when there is
// none. The claim is one short statement: no transaction stays open while
// the model runs. Rows another worker is claiming at this moment are
// skipped, so two workers never get one job.
func (s *Store) Claim(ctx context.Context, worker string, modelHashes []string, lease time.Duration) (*Job, error) {
	var j Job
	err := s.pool.QueryRow(ctx,
		`WITH next AS (
		     SELECT audit_id FROM jobs
		     WHERE model_hash = ANY($2)
		       AND ((state = 'ready' AND due_at <= now()) OR (state = 'claimed' AND lease_until < now()))
		     ORDER BY audit_id
		     FOR UPDATE SKIP LOCKED
		     LIMIT 1)
		 UPDATE jobs j
		 SET state = 'claimed', claimed_by = $1, claimed_at = now(), lease_until = now() + make_interval(secs => $3)
		 FROM next, audits a
		 WHERE j.audit_id = next.audit_id AND a.id = j.audit_id
		 RETURNING j.audit_id, a.tx_id, j.model_hash, a.request, a.response, a.res_hash, j.attempts`,
		worker, modelHashes, lease.Seconds()).
		Scan(&j.AuditID, &j.TxID, &j.ModelHash, &j.Request, &j.Response, &j.ResHash, &j.Attempts)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, fmt.Errorf("store: claim: %w", err)
	}
	return &j, nil
}

// Extend moves the end of the worker's lease on a job. held is false when
// the job is no longer the worker's: the lease ran out and another took it.
func (s *Store) Extend(ctx context.Context, worker string, auditID int64, lease time.Duration) (held bool, err error) {
	tag, err := s.pool.Exec(ctx,
		`UPDATE jobs SET lease_until = now() + make_interval(secs => $3)
		 WHERE audit_id = $1 AND state = 'claimed' AND claimed_by = $2`,
		auditID, worker, lease.Seconds())
	if err != nil {
		return false, fmt.Errorf("store: extend: %w", err)
	}
	return tag.RowsAffected() == 1, nil
}

// Release gives a job back after a try that failed on the worker's side: it
// is ready again after the backoff, with the attempt counted and the reason
// kept. The audit gets no verdict from this. held is false when the job was
// no longer the worker's.
func (s *Store) Release(ctx context.Context, worker string, auditID int64, reason string, backoff time.Duration) (held bool, err error) {
	tag, err := s.pool.Exec(ctx,
		`UPDATE jobs
		 SET state = 'ready', claimed_by = NULL, claimed_at = NULL, lease_until = NULL,
		     attempts = attempts + 1, last_error = $3, due_at = now() + make_interval(secs => $4)
		 WHERE audit_id = $1 AND state = 'claimed' AND claimed_by = $2`,
		auditID, worker, reason, backoff.Seconds())
	if err != nil {
		return false, fmt.Errorf("store: release: %w", err)
	}
	return tag.RowsAffected() == 1, nil
}

// Abandon gives a job back at once without counting an attempt: the worker
// is stopping, nothing failed.
func (s *Store) Abandon(ctx context.Context, worker string, auditID int64) error {
	_, err := s.pool.Exec(ctx,
		`UPDATE jobs SET state = 'ready', claimed_by = NULL, claimed_at = NULL, lease_until = NULL, due_at = now()
		 WHERE audit_id = $1 AND state = 'claimed' AND claimed_by = $2`,
		auditID, worker)
	if err != nil {
		return fmt.Errorf("store: abandon: %w", err)
	}
	return nil
}

// RunFact is what a worker reports about one reference run: no verdict.
type RunFact struct {
	// ResHash is the hash of the reference answer.
	ResHash string `json:"resHash"`
	// Similarity of the reference answer to the provider's, per mille.
	Similarity int `json:"similarity"`
}

var hashPattern = regexp.MustCompile(`^[0-9a-f]{64}$`)

// StoreResult stores a job's result and marks the job done, in one
// transaction, if the job is still claimed by the worker. stored is false
// when it is not: the lease ran out and another worker has the job, so this
// result is dropped.
func (s *Store) StoreResult(ctx context.Context, worker string, auditID int64, runs []RunFact, metric string) (stored bool, err error) {
	if len(runs) < 1 || len(runs) > 2 {
		return false, errors.New("store: a result has one or two runs")
	}
	for _, run := range runs {
		if !hashPattern.MatchString(run.ResHash) || run.Similarity < 0 || run.Similarity > 1000 {
			return false, errors.New("store: a run needs a resHash of 64 hex characters and a similarity from 0 to 1000")
		}
	}
	facts, err := json.Marshal(runs)
	if err != nil {
		return false, err
	}
	err = s.inTx(ctx, "store result", func(tx pgx.Tx) error {
		stored = false
		tag, err := tx.Exec(ctx,
			`UPDATE jobs SET state = 'done', claimed_by = NULL, claimed_at = NULL, lease_until = NULL
			 WHERE audit_id = $1 AND state = 'claimed' AND claimed_by = $2`,
			auditID, worker)
		if err != nil {
			return err
		}
		if tag.RowsAffected() == 0 {
			return nil
		}
		if _, err := tx.Exec(ctx,
			`INSERT INTO results (audit_id, worker, runs, metric) VALUES ($1, $2, $3, $4)`,
			auditID, worker, facts, metric); err != nil {
			return err
		}
		stored = true
		return nil
	})
	return stored, err
}

// Heartbeat records that the worker is alive and which models it serves.
func (s *Store) Heartbeat(ctx context.Context, worker string, modelHashes []string) error {
	_, err := s.pool.Exec(ctx,
		`INSERT INTO workers (id, model_hashes) VALUES ($1, $2)
		 ON CONFLICT (id) DO UPDATE SET model_hashes = EXCLUDED.model_hashes, seen_at = now()`,
		worker, modelHashes)
	if err != nil {
		return fmt.Errorf("store: heartbeat: %w", err)
	}
	return nil
}

// ModelQueue is the queue of one model hash.
type ModelQueue struct {
	// Waiting counts the jobs no worker holds; Running the ones under a
	// live lease.
	Waiting int
	Running int
	// OldestWaiting is how long the oldest waiting job has waited since its
	// audit was accepted; nil when none waits.
	OldestWaiting *time.Duration
	// WorkerSeen is when a worker serving the model last wrote its
	// heartbeat; nil when none ever did.
	WorkerSeen *time.Time
	// WorkersAlive counts the workers serving it seen in the last minute.
	WorkersAlive int
}

// Queues reports the queue of every model hash that has an open job or a
// worker.
func (s *Store) Queues(ctx context.Context) (map[string]ModelQueue, error) {
	queues := make(map[string]ModelQueue)
	rows, err := s.pool.Query(ctx,
		`SELECT model_hash,
		        count(*) FILTER (WHERE NOT running),
		        count(*) FILTER (WHERE running),
		        EXTRACT(EPOCH FROM now() - min(accepted_at) FILTER (WHERE NOT running))::float8
		 FROM (SELECT j.model_hash, a.accepted_at, (j.state = 'claimed' AND j.lease_until >= now()) AS running
		       FROM jobs j JOIN audits a ON a.id = j.audit_id
		       WHERE j.state <> 'done') open
		 GROUP BY model_hash`)
	if err != nil {
		return nil, fmt.Errorf("store: queues: %w", err)
	}
	var hash string
	var waiting, running int
	var oldest *float64
	if _, err := pgx.ForEachRow(rows, []any{&hash, &waiting, &running, &oldest}, func() error {
		q := ModelQueue{Waiting: waiting, Running: running}
		if oldest != nil {
			age := time.Duration(*oldest * float64(time.Second))
			q.OldestWaiting = &age
		}
		queues[hash] = q
		return nil
	}); err != nil {
		return nil, fmt.Errorf("store: queues: %w", err)
	}
	rows, err = s.pool.Query(ctx,
		`SELECT hash, max(seen_at), count(*) FILTER (WHERE seen_at > now() - interval '1 minute')
		 FROM workers, unnest(model_hashes) AS hash
		 GROUP BY hash`)
	if err != nil {
		return nil, fmt.Errorf("store: queues: %w", err)
	}
	var seen time.Time
	var alive int
	if _, err := pgx.ForEachRow(rows, []any{&hash, &seen, &alive}, func() error {
		q := queues[hash]
		at := seen
		q.WorkerSeen, q.WorkersAlive = &at, alive
		queues[hash] = q
		return nil
	}); err != nil {
		return nil, fmt.Errorf("store: queues: %w", err)
	}
	return queues, nil
}
