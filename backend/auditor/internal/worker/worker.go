// Package worker runs audits on one reference server. It takes jobs for the
// models that server has from the queue, runs each request on the reference
// model and writes back what it found: the hash of every reference answer
// and its similarity to the provider's. It decides nothing, posts nothing
// and holds no Hedera key; the verdict is the auditor's.
package worker

import (
	"context"
	"encoding/json"
	"log/slog"
	"sort"
	"sync"
	"time"

	"github.com/zelenevn/probono/backend/auditor/internal/compare"
	"github.com/zelenevn/probono/backend/auditor/internal/store"
	"github.com/zelenevn/probono/packages/shared"
)

// Queue is the jobs table, as a worker uses it.
type Queue interface {
	Claim(ctx context.Context, worker string, modelHashes []string, lease time.Duration) (*store.Job, error)
	Extend(ctx context.Context, worker string, auditID int64, lease time.Duration) (held bool, err error)
	Release(ctx context.Context, worker string, auditID int64, reason string, backoff time.Duration) (held bool, err error)
	Abandon(ctx context.Context, worker string, auditID int64) error
	StoreResult(ctx context.Context, worker string, auditID int64, runs []store.RunFact, metric string) (stored bool, err error)
	Heartbeat(ctx context.Context, worker string, modelHashes []string) error
}

// Reference is the reference model server.
type Reference interface {
	Complete(ctx context.Context, model string, request shared.InferenceRequest) (string, error)
}

type Options struct {
	// ID names the worker in the queue.
	ID string
	// Models maps the model hashes the reference server has to what each is
	// called there.
	Models    map[string]string
	Queue     Queue
	Reference Reference
	// ReferenceTimeout bounds one reference call.
	ReferenceTimeout time.Duration
	// Lease is how long a claim lasts without being extended. It must be
	// longer than two reference timeouts.
	Lease  time.Duration
	Metric compare.Metric
	Log    *slog.Logger
	// Poll is how often an idle worker looks for a job: 1 s when zero.
	Poll time.Duration
	// Heartbeat is how often the worker says it is alive: 10 s when zero.
	Heartbeat time.Duration
	// MinBackoff and MaxBackoff bound the wait before a job whose reference
	// call failed is due again: 2 s and 1 min when zero.
	MinBackoff time.Duration
	MaxBackoff time.Duration
}

// queueTimeout bounds one statement on the queue.
const queueTimeout = 15 * time.Second

type Worker struct {
	opt    Options
	log    *slog.Logger
	hashes []string
}

func New(opt Options) *Worker {
	if opt.Poll == 0 {
		opt.Poll = time.Second
	}
	if opt.Heartbeat == 0 {
		opt.Heartbeat = 10 * time.Second
	}
	if opt.MinBackoff == 0 {
		opt.MinBackoff = 2 * time.Second
	}
	if opt.MaxBackoff == 0 {
		opt.MaxBackoff = time.Minute
	}
	if opt.Metric == nil {
		opt.Metric = compare.Words{}
	}
	w := &Worker{opt: opt, log: opt.Log.With("worker", opt.ID)}
	for hash := range opt.Models {
		w.hashes = append(w.hashes, hash)
	}
	sort.Strings(w.hashes)
	return w
}

// Run takes jobs one at a time until ctx ends, so runs on the reference
// server never overlap.
func (w *Worker) Run(ctx context.Context) {
	var lastBeat time.Time
	timer := time.NewTimer(0)
	defer timer.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-timer.C:
		}
		for ctx.Err() == nil {
			if time.Since(lastBeat) >= w.opt.Heartbeat {
				w.heartbeat(ctx)
				lastBeat = time.Now()
			}
			qctx, cancel := context.WithTimeout(ctx, queueTimeout)
			job, err := w.opt.Queue.Claim(qctx, w.opt.ID, w.hashes, w.opt.Lease)
			cancel()
			if err != nil {
				if ctx.Err() == nil {
					w.log.Error("the queue could not be read", "err", clip(err.Error()))
				}
				break
			}
			if job == nil {
				break
			}
			w.run(ctx, job)
		}
		timer.Reset(w.opt.Poll)
	}
}

func (w *Worker) heartbeat(ctx context.Context) {
	qctx, cancel := context.WithTimeout(ctx, queueTimeout)
	defer cancel()
	if err := w.opt.Queue.Heartbeat(qctx, w.opt.ID, w.hashes); err != nil && ctx.Err() == nil {
		w.log.Warn("the heartbeat could not be written", "err", clip(err.Error()))
	}
}

// run does one claimed job: one reference run, a second when the first does
// not give the receipt's hash, then the result. While it runs, the lease is
// extended; if the lease is lost all the same, the run is given up.
func (w *Worker) run(ctx context.Context, job *store.Job) {
	log := w.log.With("tx_id", job.TxID, "model_hash", job.ModelHash)
	runCtx, stopRun := context.WithCancel(ctx)
	defer stopRun()
	var keeper sync.WaitGroup
	lost := false
	keeper.Go(func() {
		lost = w.keepLease(runCtx, stopRun, job)
	})
	// stopKeeper ends the lease keeper and says whether the lease was lost.
	stopKeeper := func() bool {
		stopRun()
		keeper.Wait()
		return lost
	}

	runs, err := w.reference(runCtx, job, log)
	if stopKeeper() {
		log.Warn("the lease was lost: another worker has the job, this run is dropped")
		return
	}
	// The queue is told how the job ended even when the worker is stopping.
	qctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), queueTimeout)
	defer cancel()
	switch {
	case err != nil && ctx.Err() != nil:
		// Stopping, not failing: the job goes back as it was.
		if err := w.opt.Queue.Abandon(qctx, w.opt.ID, job.AuditID); err != nil {
			log.Warn("the job could not be given back; its lease will run out", "err", clip(err.Error()))
		}
	case err != nil:
		w.release(qctx, job, err, log)
	default:
		stored, err := w.opt.Queue.StoreResult(qctx, w.opt.ID, job.AuditID, runs, w.opt.Metric.Name())
		switch {
		case err != nil:
			// Not released: the lease runs out and the job is run again.
			log.Error("the result could not be stored", "err", clip(err.Error()))
		case !stored:
			log.Warn("the result was dropped: the job is no longer this worker's")
		default:
			log.Info("result stored", "runs", len(runs))
		}
	}
}

// reference makes the runs. Any error is this side failing, never a finding
// about a provider.
func (w *Worker) reference(ctx context.Context, job *store.Job, log *slog.Logger) ([]store.RunFact, error) {
	var request shared.InferenceRequest
	if err := json.Unmarshal(job.Request, &request); err != nil {
		return nil, err
	}
	var runs []store.RunFact
	// One run; a second only when the first does not match.
	for len(runs) < 2 {
		rctx, cancel := context.WithTimeout(ctx, w.opt.ReferenceTimeout)
		text, err := w.opt.Reference.Complete(rctx, w.opt.Models[job.ModelHash], request)
		cancel()
		if err != nil {
			return nil, err
		}
		run := store.RunFact{ResHash: shared.ResHash(text), Similarity: w.opt.Metric.Similarity(string(job.Response), text)}
		runs = append(runs, run)
		log.Info("reference run", "run", len(runs), "match", run.ResHash == job.ResHash,
			"similarity", run.Similarity, "metric", w.opt.Metric.Name())
		if run.ResHash == job.ResHash {
			break
		}
	}
	return runs, nil
}

// release gives the job back with a backoff and counts the attempt.
func (w *Worker) release(ctx context.Context, job *store.Job, cause error, log *slog.Logger) {
	failures := job.Attempts + 1
	backoff := w.opt.MaxBackoff
	if failures < 6 {
		backoff = min(w.opt.MinBackoff<<(failures-1), w.opt.MaxBackoff)
	}
	level := slog.LevelWarn
	if failures >= 3 {
		level = slog.LevelError
	}
	log.Log(ctx, level, "the reference model could not be run", "failures", failures,
		"retry_in", backoff.String(), "err", clip(cause.Error()))
	held, err := w.opt.Queue.Release(ctx, w.opt.ID, job.AuditID, clip(cause.Error()), backoff)
	switch {
	case err != nil:
		log.Warn("the job could not be given back; its lease will run out", "err", clip(err.Error()))
	case !held:
		log.Warn("the job was no longer this worker's when it failed")
	}
}

// keepLease extends the lease three times per lease, with a heartbeat, until
// ctx ends. It reports true, and stops the run, when the job is no longer
// the worker's.
func (w *Worker) keepLease(ctx context.Context, stopRun func(), job *store.Job) (lost bool) {
	ticker := time.NewTicker(w.opt.Lease / 3)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return false
		case <-ticker.C:
		}
		qctx, cancel := context.WithTimeout(ctx, queueTimeout)
		held, err := w.opt.Queue.Extend(qctx, w.opt.ID, job.AuditID, w.opt.Lease)
		cancel()
		switch {
		case ctx.Err() != nil:
			return false
		case err != nil:
			w.log.Warn("the lease could not be extended", "tx_id", job.TxID, "err", clip(err.Error()))
		case !held:
			stopRun()
			return true
		}
		w.heartbeat(ctx)
	}
}

func clip(s string) string {
	const limit = 512
	if len(s) > limit {
		return s[:limit]
	}
	return s
}
