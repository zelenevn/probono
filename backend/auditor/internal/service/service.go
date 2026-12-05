// Package service is the auditor itself: it accepts audits, re-runs them on
// the reference model one at a time, queues the verdicts for the receipt
// log, keeps the score table and delists.
package service

import (
	"context"
	"fmt"
	"log/slog"
	"sync"
	"time"

	"github.com/zelenevn/probono/backend/auditor/internal/audit"
	"github.com/zelenevn/probono/backend/auditor/internal/compare"
	"github.com/zelenevn/probono/backend/auditor/internal/delist"
	"github.com/zelenevn/probono/backend/auditor/internal/indexer"
	"github.com/zelenevn/probono/backend/auditor/internal/outbox"
	"github.com/zelenevn/probono/backend/auditor/internal/registry"
	"github.com/zelenevn/probono/backend/auditor/rating"
	"github.com/zelenevn/probono/packages/shared"
)

// Method is the audit.result method of this auditor: the request is run
// again with the same seed and the answers must match.
const Method = "rerun-seed-match"

const (
	// maxReason is the longest reason a provider.delisted may carry.
	maxReason = 120
	idlePoll  = time.Second
)

// Payments is the indexer, as the auditor uses it.
type Payments interface {
	Payment(ctx context.Context, txID string) (indexer.Payment, error)
}

// Reference is the reference model server.
type Reference interface {
	Complete(ctx context.Context, model string, request shared.InferenceRequest) (string, error)
}

type Options struct {
	// Account is the auditor's Hedera account: only its messages count.
	Account string
	// Topic is the receipt log the auditor posts to.
	Topic     string
	Registry  *registry.Registry
	Payments  Payments
	Reference Reference
	// ReferenceTimeout bounds one reference call.
	ReferenceTimeout time.Duration
	Metric           compare.Metric
	Outbox           *outbox.Outbox
	Audits           *audit.Store
	Delisting        *delist.Runner
	Log              *slog.Logger
	// MinBackoff and MaxBackoff bound the wait before an audit whose
	// reference call failed is tried again: 2 s and 1 min when zero.
	MinBackoff time.Duration
	MaxBackoff time.Duration
}

// retry is what is known about an audit's failed reference calls. It is not
// stored: a restart tries every queued audit at once.
type retry struct {
	failures int
	next     time.Time
	err      string
}

type Service struct {
	opt Options
	log *slog.Logger

	// mu guards the fields below, and is held while a verdict is queued and
	// counted, so the table always matches the outbox's order.
	mu    sync.Mutex
	table *rating.Table
	// verdicts holds every payment that has an audit.result of this auditor,
	// on the topic or in the outbox.
	verdicts map[string]string
	// announced holds the providers with a provider.delisted of this
	// auditor, on the topic or in the outbox.
	announced map[string]bool
	retries   map[string]*retry

	wake chan struct{}
}

func resultKey(txID string) string       { return "audit.result:" + txID }
func delistedKey(provider string) string { return "provider.delisted:" + provider }

// New rebuilds the scores and returns the service. topic is the whole
// receipt log, as shared.ReadTopic read it from sequence 1.
//
// The score table is the auditor's own audit.result and provider.delisted
// messages on the topic in their order, the first audit.result per payment
// only, followed by the outbox's messages the topic does not show, in the
// order they were queued. Messages of other accounts are ignored: the topic
// is open.
func New(opt Options, topic []shared.TopicMessage) (*Service, error) {
	if opt.MinBackoff == 0 {
		opt.MinBackoff = 2 * time.Second
	}
	if opt.MaxBackoff == 0 {
		opt.MaxBackoff = time.Minute
	}
	if opt.Metric == nil {
		opt.Metric = compare.Words{}
	}
	s := &Service{
		opt: opt, log: opt.Log,
		table:     rating.NewTable(),
		verdicts:  make(map[string]string),
		announced: make(map[string]bool),
		retries:   make(map[string]*retry),
		wake:      make(chan struct{}, 1),
	}
	for _, m := range topic {
		if m.Payer != opt.Account {
			continue
		}
		s.count(m.Message)
	}
	onTopic := len(s.verdicts)
	for _, e := range opt.Outbox.Entries() {
		message, err := shared.DecodeMessage(e.Message)
		if err != nil {
			return nil, fmt.Errorf("outbox: the message for %s is not valid: %w", e.Key, err)
		}
		if s.count(message) || e.Posted {
			continue
		}
		// The topic already has a message for this key: this one must not
		// be posted as a second.
		if err := opt.Outbox.MarkPosted(e.Key); err != nil {
			return nil, err
		}
	}
	s.mu.Lock()
	s.announceDelistings()
	s.mu.Unlock()
	s.log.Info("scores rebuilt", "topic", opt.Topic, "topic_messages", len(topic), "results_on_topic", onTopic,
		"results", len(s.verdicts), "delisted", len(s.table.Delisted()), "outbox_pending", opt.Outbox.Pending())
	return s, nil
}

// count applies one of the auditor's messages to the table. It reports false
// when the message is one the table already has: a second audit.result for a
// payment or a second provider.delisted for a provider.
func (s *Service) count(message shared.Message) bool {
	switch m := message.(type) {
	case shared.AuditResult:
		if _, seen := s.verdicts[m.TxID]; seen {
			return false
		}
		s.verdicts[m.TxID] = m.Verdict
		s.table.Apply(m.Provider, m.Verdict, m.TxID)
	case shared.ProviderDelisted:
		if s.announced[m.Provider] {
			return false
		}
		s.announced[m.Provider] = true
		s.table.Delist(m.Provider, m.Reason)
	}
	return true
}

// announceDelistings queues a provider.delisted for every delisted provider
// that has none, and starts the delisting actions. It is called with the
// lock held, after every verdict and on every tick, so a failed write is
// made up for.
func (s *Service) announceDelistings() {
	for _, provider := range s.table.Delisted() {
		s.opt.Delisting.Enqueue(provider)
		if s.announced[provider] {
			continue
		}
		reason := s.table.Get(provider).Reason
		if len(reason) > maxReason {
			reason = reason[:maxReason]
		}
		message, err := shared.EncodeMessage(shared.ProviderDelisted{V: 1, Type: "provider.delisted", Provider: provider, Reason: reason})
		if err == nil {
			_, _, err = s.opt.Outbox.Add(delistedKey(provider), message)
		}
		if err != nil {
			s.log.Error("provider.delisted could not be queued", "provider", provider, "err", err.Error())
			continue
		}
		s.announced[provider] = true
		s.log.Warn("provider delisted", "provider", provider, "reason", reason)
	}
}

// Run takes queued audits in the order accepted and runs them one at a time
// until ctx ends.
func (s *Service) Run(ctx context.Context) {
	timer := time.NewTimer(0)
	defer timer.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-s.wake:
		case <-timer.C:
		}
		for ctx.Err() == nil {
			a, ok := s.nextDue()
			if !ok {
				break
			}
			s.runOne(ctx, a)
		}
		s.mu.Lock()
		s.announceDelistings()
		s.mu.Unlock()
		// A retry is never due sooner than the shortest backoff.
		timer.Reset(min(idlePoll, s.opt.MinBackoff))
	}
}

// nextDue is the first queued audit that is not waiting out a failure.
func (s *Service) nextDue() (audit.Audit, bool) {
	now := time.Now()
	queued := s.opt.Audits.Queued()
	s.mu.Lock()
	defer s.mu.Unlock()
	for _, a := range queued {
		if r := s.retries[a.TxID]; r == nil || !now.Before(r.next) {
			return a, true
		}
	}
	return audit.Audit{}, false
}

// runOne re-runs one audit and, when that gives a verdict, records it. A
// failure on the auditor's side leaves the audit queued.
func (s *Service) runOne(ctx context.Context, a audit.Audit) {
	s.mu.Lock()
	verdict, decided := s.verdicts[a.TxID]
	s.mu.Unlock()
	if decided {
		// A run before a restart got as far as queuing the result.
		s.complete(a, verdict)
		return
	}
	// One run; a second only when the first does not match.
	for len(a.Runs) < 2 && (len(a.Runs) == 0 || !a.Runs[0].Match) {
		rctx, cancel := context.WithTimeout(ctx, s.opt.ReferenceTimeout)
		text, err := s.opt.Reference.Complete(rctx, a.Reference, a.Request)
		cancel()
		if err != nil {
			if ctx.Err() == nil {
				s.failed(a, "the reference model could not be run", err)
			}
			return
		}
		run := audit.Run{ResHash: shared.ResHash(text), Similarity: s.opt.Metric.Similarity(a.Response, text)}
		run.Match = run.ResHash == a.Receipt.ResHash
		a.Runs = append(a.Runs, run)
		s.log.Info("reference run", "tx_id", a.TxID, "provider", a.Provider, "run", len(a.Runs),
			"match", run.Match, "similarity", run.Similarity, "metric", s.opt.Metric.Name())
		if err := s.opt.Audits.Update(a); err != nil {
			s.failed(a, "the audit could not be written", err)
			return
		}
	}
	verdict = rating.Fail
	for _, run := range a.Runs {
		if run.Match {
			verdict = rating.Pass
		}
	}
	s.decide(a, verdict)
}

// decide queues the audit.result, counts it and delists when it has to.
func (s *Service) decide(a audit.Audit, verdict string) {
	message, err := shared.EncodeMessage(shared.AuditResult{
		V: 1, Type: "audit.result", TxID: a.TxID, Provider: a.Provider, Verdict: verdict, Method: Method,
	})
	if err != nil {
		s.failed(a, "the audit.result could not be built", err)
		return
	}
	s.mu.Lock()
	stored, added, err := s.opt.Outbox.Add(resultKey(a.TxID), message)
	if err != nil {
		s.mu.Unlock()
		s.failed(a, "the audit.result could not be queued", err)
		return
	}
	if added {
		s.verdicts[a.TxID] = verdict
		standing, _ := s.table.Apply(a.Provider, verdict, a.TxID)
		s.log.Info("verdict", "tx_id", a.TxID, "provider", a.Provider, "verdict", verdict, "score", standing.Score)
		s.announceDelistings()
	} else if earlier, err := shared.DecodeMessage(stored); err == nil {
		// The payment already has its result; that one stands.
		if result, ok := earlier.(shared.AuditResult); ok {
			verdict = result.Verdict
		}
	}
	s.mu.Unlock()
	s.complete(a, verdict)
}

func (s *Service) complete(a audit.Audit, verdict string) {
	a.State, a.Verdict, a.CompletedAt = audit.Done, verdict, time.Now().UTC()
	for _, run := range a.Runs {
		if a.Similarity == nil || run.Similarity > *a.Similarity {
			a.Similarity = &run.Similarity
		}
	}
	if err := s.opt.Audits.Update(a); err != nil {
		// The result is queued; only the record lags. The next pass finds
		// the verdict and writes it again.
		s.failed(a, "the audit could not be written", err)
		return
	}
	s.mu.Lock()
	delete(s.retries, a.TxID)
	s.mu.Unlock()
}

// failed leaves the audit queued and sets when it is tried again.
func (s *Service) failed(a audit.Audit, msg string, err error) {
	s.mu.Lock()
	r := s.retries[a.TxID]
	if r == nil {
		r = &retry{}
		s.retries[a.TxID] = r
	}
	r.failures++
	backoff := s.opt.MaxBackoff
	if r.failures < 6 {
		backoff = min(s.opt.MinBackoff<<(r.failures-1), s.opt.MaxBackoff)
	}
	r.next, r.err = time.Now().Add(backoff), clip(err.Error())
	failures := r.failures
	s.mu.Unlock()
	level := slog.LevelWarn
	if failures >= 3 {
		level = slog.LevelError
	}
	s.log.Log(context.Background(), level, msg, "tx_id", a.TxID, "failures", failures,
		"retry_in", backoff.String(), "err", clip(err.Error()))
}

func clip(s string) string {
	const limit = 512
	if len(s) > limit {
		return s[:limit]
	}
	return s
}
