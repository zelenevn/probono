package service

import (
	"context"
	"time"

	"github.com/zelenevn/probono/backend/auditor/internal/store"
)

// Where a message of the auditor is.
const (
	MessageQueued = "queued"
	MessagePosted = "posted"
)

// AuditView is an audit as the API shows it. The request and the answer are
// left out: the API is public and they are the lab's.
type AuditView struct {
	TxID string `json:"txId"`
	// State is "accepted" (waiting for a worker), "running" (a worker has
	// it), "settled" (the verdict is in, its message is queued) or "posted"
	// (the message is on the topic).
	State       string     `json:"state"`
	Provider    string     `json:"provider"`
	Model       string     `json:"model"`
	ModelHash   string     `json:"modelHash"`
	GrantID     string     `json:"grantId,omitempty"`
	AcceptedAt  time.Time  `json:"acceptedAt"`
	CompletedAt *time.Time `json:"completedAt"`
	// Verdict is "pass" or "fail", null until the audit is settled.
	Verdict *string `json:"verdict"`
	Method  string  `json:"method"`
	// Similarity is the better of the runs', per mille; null until settled.
	Similarity       *int        `json:"similarity"`
	SimilarityMetric *string     `json:"similarityMetric"`
	Runs             []store.Run `json:"runs"`
	// Message says where the audit.result is: "queued" or "posted"; null
	// until there is one.
	Message *string `json:"message"`
	// TopicSequence is the audit.result's sequence number on the topic,
	// null until it is posted and the number is known.
	TopicSequence *int64 `json:"topicSequence"`
	// Worker is the worker that has the job while the audit is running.
	Worker *string `json:"worker"`
	// ReferenceFailures counts the tries that gave no result because a
	// worker's side failed; LastError is the last of them.
	ReferenceFailures int     `json:"referenceFailures"`
	LastError         *string `json:"lastError"`
}

func optional(s string) *string {
	if s == "" {
		return nil
	}
	return &s
}

// View shows an audit.
func View(a store.Audit) AuditView {
	v := AuditView{
		TxID: a.TxID, State: a.State, Provider: a.Provider, Model: a.Model, ModelHash: a.ModelHash, GrantID: a.GrantID,
		AcceptedAt: a.AcceptedAt, CompletedAt: a.SettledAt, Verdict: optional(a.Verdict), Method: Method,
		Similarity: a.Similarity, SimilarityMetric: optional(a.Metric), Runs: a.Runs,
		TopicSequence: a.TopicSequence, Worker: optional(a.Worker),
		ReferenceFailures: a.Attempts, LastError: optional(a.LastError),
	}
	if v.Runs == nil {
		v.Runs = []store.Run{}
	}
	switch a.State {
	case store.Settled:
		v.Message = optional(MessageQueued)
	case store.Posted:
		v.Message = optional(MessagePosted)
	}
	return v
}

// Audit finds an audit by its payment.
func (s *Service) Audit(ctx context.Context, txID string) (AuditView, bool, error) {
	normalized, ok := NormalizeTxID(txID)
	if !ok {
		return AuditView{}, false, nil
	}
	a, found, err := s.opt.Store.Audit(ctx, normalized)
	if err != nil || !found {
		return AuditView{}, false, err
	}
	return View(a), true, nil
}

// Action is where one delisting action stands.
type Action struct {
	Action string `json:"action"`
	// State is "pending", "done" or "failed"; a failed one is tried again.
	State string `json:"state"`
	// Error is why a failed action failed, or what a pending one waits for.
	Error string `json:"error,omitempty"`
	// TxHash is the Sepolia transaction of an ENS action, once it has one.
	TxHash string `json:"txHash,omitempty"`
}

// Delisting is what became of a provider's delisting.
type Delisting struct {
	Reason string `json:"reason"`
	// Message says where the provider.delisted is: "queued" or "posted".
	Message string   `json:"message"`
	Actions []Action `json:"actions"`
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
func (s *Service) Providers(ctx context.Context) ([]ProviderView, error) {
	providers, err := s.opt.Store.Providers(ctx)
	if err != nil {
		return nil, err
	}
	views := make([]ProviderView, 0, len(providers))
	for _, p := range providers {
		v := ProviderView{
			Provider: p.Name, Account: p.Account, Score: p.Score, Passes: p.Passes, Fails: p.Fails, Delisted: p.Delisted,
		}
		if p.Delisted {
			d := &Delisting{Reason: p.Reason, Message: MessageQueued, Actions: []Action{}}
			_, posted, err := s.opt.Store.MessageState(ctx, store.DelistedKey(p.Name))
			if err != nil {
				return nil, err
			}
			if posted {
				d.Message = MessagePosted
			}
			actions, err := s.opt.Store.Actions(ctx, p.Name)
			if err != nil {
				return nil, err
			}
			for _, a := range actions {
				d.Actions = append(d.Actions, Action{Action: a.Action, State: a.State, Error: a.Error, TxHash: a.TxHash})
			}
			v.Delisting = d
		}
		views = append(views, v)
	}
	return views, nil
}

// ModelView is a registered model with its queue.
type ModelView struct {
	ModelHash string `json:"modelHash"`
	Name      string `json:"name"`
	// WaitingJobs counts the audits of this model no worker has taken;
	// RunningJobs the ones a worker holds.
	WaitingJobs int `json:"waitingJobs"`
	RunningJobs int `json:"runningJobs"`
	// OldestWaitingSeconds is how long the oldest waiting audit has waited
	// since it was accepted; null when none waits.
	OldestWaitingSeconds *int64 `json:"oldestWaitingSeconds"`
	// WorkerLastSeenAt is when a worker serving this model last said it was
	// alive; null when none ever did. Audits of a model nobody serves stay
	// accepted.
	WorkerLastSeenAt *time.Time `json:"workerLastSeenAt"`
	// Workers counts the workers serving it seen in the last minute.
	Workers int `json:"workers"`
}

// Models lists every registered model, by hash.
func (s *Service) Models(ctx context.Context) ([]ModelView, error) {
	queues, err := s.opt.Store.Queues(ctx)
	if err != nil {
		return nil, err
	}
	hashes := s.opt.Registry.ModelHashes()
	views := make([]ModelView, 0, len(hashes))
	for _, hash := range hashes {
		q := queues[hash]
		v := ModelView{
			ModelHash: hash, Name: s.opt.Registry.Models[hash].Name,
			WaitingJobs: q.Waiting, RunningJobs: q.Running, WorkerLastSeenAt: q.WorkerSeen, Workers: q.WorkersAlive,
		}
		if q.OldestWaiting != nil {
			seconds := int64(q.OldestWaiting.Seconds())
			v.OldestWaitingSeconds = &seconds
		}
		views = append(views, v)
	}
	return views, nil
}

// Stats is what /healthz shows.
func (s *Service) Stats(ctx context.Context) (store.Stats, error) {
	return s.opt.Store.Stats(ctx)
}
