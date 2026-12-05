// Package service is the auditor's authority: it accepts audits into the
// database, turns the results its workers store into verdicts and scores,
// and keeps the database in line with the receipt log. It never runs a
// model.
package service

import (
	"context"
	"log/slog"
	"time"

	"github.com/zelenevn/probono/backend/auditor/internal/indexer"
	"github.com/zelenevn/probono/backend/auditor/internal/registry"
	"github.com/zelenevn/probono/backend/auditor/internal/store"
	"github.com/zelenevn/probono/packages/shared"
)

// Method is the audit.result method of this auditor.
const Method = store.Method

// storeTimeout bounds one transaction of the settle loop.
const storeTimeout = 30 * time.Second

// Payments is the indexer, as the auditor uses it.
type Payments interface {
	Payment(ctx context.Context, txID string) (indexer.Payment, error)
}

type Options struct {
	// Account is the auditor's Hedera account: only its messages count.
	Account string
	// Topic is the receipt log the auditor posts to.
	Topic    string
	Registry *registry.Registry
	Payments Payments
	Store    *store.Store
	// Actions names the delisting actions a delisting creates.
	Actions []string
	Log     *slog.Logger
	// Poll is how often the settle loop looks for results when it has
	// none: 1 s when zero.
	Poll time.Duration
}

type Service struct {
	opt Options
	log *slog.Logger
}

func New(opt Options) *Service {
	if opt.Poll == 0 {
		opt.Poll = time.Second
	}
	return &Service{opt: opt, log: opt.Log}
}

// Reconcile brings the database in line with the receipt log before
// anything else runs. topic is the whole log, as shared.ReadTopic read it
// from sequence 1. A standing that the topic gives differently from what the
// database held is logged with both values; the topic's is kept.
func (s *Service) Reconcile(ctx context.Context, topic []shared.TopicMessage) error {
	if err := s.opt.Store.SyncProviders(ctx, s.opt.Registry.Accounts()); err != nil {
		return err
	}
	report, err := s.opt.Store.Reconcile(ctx, s.opt.Account, topic, s.opt.Actions)
	if err != nil {
		return err
	}
	for _, c := range report.Corrections {
		s.log.Warn("the stored standing was not what the receipt log gives; the log's is kept", "provider", c.Provider,
			"stored_score", c.Had.Score, "stored_passes", c.Had.Passes, "stored_fails", c.Had.Fails, "stored_delisted", c.Had.Delisted,
			"score", c.Now.Score, "passes", c.Now.Passes, "fails", c.Now.Fails, "delisted", c.Now.Delisted)
	}
	s.log.Info("reconciled with the receipt log", "topic", s.opt.Topic, "topic_messages", len(topic),
		"own_on_topic", report.OnTopic, "imported", report.Imported, "not_on_topic_yet", report.Queued,
		"corrected_providers", len(report.Corrections))
	return nil
}

// Run settles results in the order they were stored, one transaction each,
// until ctx ends. It is the only writer of verdicts, scores and outbox rows,
// so the order it settles in is the order of the outbox and of the topic.
func (s *Service) Run(ctx context.Context) {
	timer := time.NewTimer(0)
	defer timer.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-timer.C:
		}
		for ctx.Err() == nil && s.settle(ctx) {
		}
		timer.Reset(s.opt.Poll)
	}
}

// settle settles the results that wait, and reports whether there may be
// more.
func (s *Service) settle(ctx context.Context) bool {
	const batch = 100
	lctx, cancel := context.WithTimeout(ctx, storeTimeout)
	ids, err := s.opt.Store.Unsettled(lctx, batch)
	cancel()
	if err != nil {
		if ctx.Err() == nil {
			s.log.Error("the results could not be read", "err", clip(err.Error()))
		}
		return false
	}
	for _, id := range ids {
		sctx, cancel := context.WithTimeout(ctx, storeTimeout)
		settled, err := s.opt.Store.Settle(sctx, id, s.opt.Actions)
		cancel()
		if err != nil {
			// Nothing of it was stored. Later results wait behind it: the
			// order of settling is the order of the topic.
			if ctx.Err() == nil {
				s.log.Error("a result could not be settled", "result", id, "err", clip(err.Error()))
			}
			return false
		}
		switch {
		case settled.Ignored:
			s.log.Info("result ignored: the audit already has its verdict", "result", id, "tx_id", settled.TxID)
		default:
			s.log.Info("verdict", "tx_id", settled.TxID, "provider", settled.Provider, "verdict", settled.Verdict,
				"similarity", settled.Similarity, "score", settled.Score)
			if settled.Delisted {
				s.log.Warn("provider delisted", "provider", settled.Provider, "score", settled.Score, "tx_id", settled.TxID)
			}
		}
	}
	return len(ids) == batch
}

func clip(s string) string {
	const limit = 512
	if len(s) > limit {
		return s[:limit]
	}
	return s
}
