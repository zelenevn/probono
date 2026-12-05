package service

import (
	"time"

	"github.com/zelenevn/probono/backend/auditor/internal/audit"
	"github.com/zelenevn/probono/backend/auditor/internal/delist"
)

// Where a message of the auditor is.
const (
	MessageQueued = "queued"
	MessagePosted = "posted"
)

// AuditView is an audit as the API shows it. The request and the answer are
// left out: the API is public and they are the lab's.
type AuditView struct {
	TxID        string     `json:"txId"`
	State       string     `json:"state"`
	Provider    string     `json:"provider"`
	Model       string     `json:"model"`
	GrantID     string     `json:"grantId,omitempty"`
	AcceptedAt  time.Time  `json:"acceptedAt"`
	CompletedAt *time.Time `json:"completedAt"`
	// Verdict is "pass" or "fail", null until the audit is done.
	Verdict *string `json:"verdict"`
	Method  string  `json:"method"`
	// Similarity is the better of the runs', per mille; null before a run.
	Similarity       *int        `json:"similarity"`
	SimilarityMetric string      `json:"similarityMetric"`
	Runs             []audit.Run `json:"runs"`
	// Message says where the audit.result is: "queued" or "posted"; null
	// until there is one.
	Message *string `json:"message"`
	// ReferenceFailures counts the tries that gave no verdict because the
	// auditor's side failed; LastError is the last of them.
	ReferenceFailures int     `json:"referenceFailures"`
	LastError         *string `json:"lastError"`
}

// View shows an audit.
func (s *Service) View(a audit.Audit) AuditView {
	v := AuditView{
		TxID: a.TxID, State: a.State, Provider: a.Provider, Model: a.Receipt.Model, GrantID: a.GrantID,
		AcceptedAt: a.AcceptedAt, Method: Method, Similarity: a.Similarity,
		SimilarityMetric: s.opt.Metric.Name(), Runs: a.Runs,
	}
	if v.Runs == nil {
		v.Runs = []audit.Run{}
	}
	if v.Similarity == nil {
		for _, run := range a.Runs {
			if v.Similarity == nil || run.Similarity > *v.Similarity {
				v.Similarity = &run.Similarity
			}
		}
	}
	if a.State == audit.Done {
		v.Verdict, v.CompletedAt = &a.Verdict, &a.CompletedAt
	}
	v.Message = s.messageState(resultKey(a.TxID))
	s.mu.Lock()
	defer s.mu.Unlock()
	if r := s.retries[a.TxID]; r != nil {
		lastError := r.err
		v.ReferenceFailures, v.LastError = r.failures, &lastError
	}
	return v
}

// messageState is nil for a key the outbox has no message for, and for one
// only the topic showed.
func (s *Service) messageState(key string) *string {
	e, ok := s.opt.Outbox.Get(key)
	if !ok {
		return nil
	}
	state := MessageQueued
	if e.Posted {
		state = MessagePosted
	}
	return &state
}

// Audit finds an audit by its payment.
func (s *Service) Audit(txID string) (AuditView, bool) {
	normalized, ok := NormalizeTxID(txID)
	if !ok {
		return AuditView{}, false
	}
	a, ok := s.opt.Audits.Get(normalized)
	if !ok {
		return AuditView{}, false
	}
	return s.View(a), true
}

// Delisting is what became of a provider's delisting.
type Delisting struct {
	Reason string `json:"reason"`
	// Message says where the provider.delisted is: "queued" or "posted".
	Message string          `json:"message"`
	Actions []delist.Action `json:"actions"`
}

// ProviderView is a registered provider as the API shows it.
type ProviderView struct {
	Provider string `json:"provider"`
	Account  string `json:"account"`
	Score    int    `json:"score"`
	Passes   int    `json:"passes"`
	Fails    int    `json:"fails"`
	Delisted bool   `json:"delisted"`
	// Delisting is null for a listed provider.
	Delisting *Delisting `json:"delisting"`
}

// Providers lists every registered provider, by name.
func (s *Service) Providers() []ProviderView {
	names := s.opt.Registry.ProviderNames()
	views := make([]ProviderView, 0, len(names))
	s.mu.Lock()
	defer s.mu.Unlock()
	for _, name := range names {
		standing := s.table.Get(name)
		v := ProviderView{
			Provider: name, Account: s.opt.Registry.Providers[name].Account,
			Score: standing.Score, Passes: standing.Passes, Fails: standing.Fails, Delisted: standing.Delisted,
		}
		if standing.Delisted {
			d := &Delisting{Reason: standing.Reason, Message: MessageQueued, Actions: s.opt.Delisting.Actions(name)}
			// A provider.delisted only the topic showed is posted too.
			if state := s.messageState(delistedKey(name)); s.announced[name] && (state == nil || *state == MessagePosted) {
				d.Message = MessagePosted
			}
			v.Delisting = d
		}
		views = append(views, v)
	}
	return views
}

// Stats is what /healthz shows.
type Stats struct {
	Queued        int `json:"queuedAudits"`
	OutboxPending int `json:"unpostedMessages"`
}

func (s *Service) Stats() Stats {
	return Stats{Queued: len(s.opt.Audits.Queued()), OutboxPending: s.opt.Outbox.Pending()}
}
