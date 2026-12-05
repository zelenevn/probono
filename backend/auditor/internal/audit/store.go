// Package audit keeps the accepted audits on disk, one file per payment.
package audit

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/zelenevn/probono/backend/auditor/internal/outbox"
	"github.com/zelenevn/probono/packages/shared"
)

// The states of an audit.
const (
	// Queued: accepted, no verdict yet.
	Queued = "queued"
	// Done: the verdict is reached and its audit.result is in the outbox.
	Done = "done"
)

// Run is one re-run on the reference model.
type Run struct {
	// Match: the reference answer has the receipt's response hash.
	Match bool `json:"match"`
	// Similarity of the reference answer to the provider's, per mille.
	Similarity int `json:"similarity"`
	// ResHash is the hash of the reference answer.
	ResHash string `json:"resHash"`
}

// Audit is one accepted audit. The file holds the request and the answer as
// they were reported; the API does not show them.
type Audit struct {
	// Number is the order of acceptance.
	Number   int64  `json:"number"`
	TxID     string `json:"txId"`
	State    string `json:"state"`
	Provider string `json:"provider"`
	Payee    string `json:"payee"`
	GrantID  string `json:"grantId,omitempty"`

	Request  shared.InferenceRequest `json:"request"`
	Response string                  `json:"response"`
	Receipt  shared.UsageReceipt     `json:"receipt"`
	// Reference is the model name sent to the reference server.
	Reference string `json:"reference"`

	AcceptedAt  time.Time `json:"acceptedAt"`
	CompletedAt time.Time `json:"completedAt,omitzero"`
	Runs        []Run     `json:"runs,omitempty"`
	Verdict     string    `json:"verdict,omitempty"`
	// Similarity is the better of the runs', per mille.
	Similarity *int `json:"similarity,omitempty"`
}

// Store holds the audits in memory and writes each change through to its
// file.
type Store struct {
	dir string

	mu     sync.Mutex
	audits map[string]*Audit
	last   int64
}

// Open creates dir if needed and loads the audits of earlier runs.
func Open(dir string) (*Store, error) {
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return nil, fmt.Errorf("audits: %w", err)
	}
	s := &Store{dir: dir, audits: make(map[string]*Audit)}
	files, err := os.ReadDir(dir)
	if err != nil {
		return nil, fmt.Errorf("audits: %w", err)
	}
	for _, f := range files {
		name, isAudit := strings.CutSuffix(f.Name(), ".json")
		if !isAudit {
			if strings.HasSuffix(f.Name(), ".tmp") {
				os.Remove(filepath.Join(dir, f.Name()))
			}
			continue
		}
		raw, err := os.ReadFile(filepath.Join(dir, f.Name()))
		if err != nil {
			return nil, fmt.Errorf("audits: %w", err)
		}
		var a Audit
		if err := json.Unmarshal(raw, &a); err != nil || a.TxID != name || (a.State != Queued && a.State != Done) {
			return nil, fmt.Errorf("audits: %s is not an audit file", f.Name())
		}
		s.audits[a.TxID] = &a
		s.last = max(s.last, a.Number)
	}
	return s, nil
}

func clone(a *Audit) Audit {
	c := *a
	c.Request.Messages = slices.Clone(a.Request.Messages)
	c.Runs = slices.Clone(a.Runs)
	return c
}

func (s *Store) Get(txID string) (Audit, bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	a, ok := s.audits[txID]
	if !ok {
		return Audit{}, false
	}
	return clone(a), true
}

// Add stores a new audit and gives it its number. When the payment already
// has an audit, that one is returned and added is false.
func (s *Store) Add(a Audit) (stored Audit, added bool, err error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if existing, ok := s.audits[a.TxID]; ok {
		return clone(existing), false, nil
	}
	a.Number = s.last + 1
	if err := s.save(&a); err != nil {
		return Audit{}, false, err
	}
	s.last = a.Number
	kept := clone(&a)
	s.audits[a.TxID] = &kept
	return a, true, nil
}

// Update replaces a stored audit. On an error neither the file nor the
// memory has changed.
func (s *Store) Update(a Audit) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if _, ok := s.audits[a.TxID]; !ok {
		return fmt.Errorf("audits: %s is not stored", a.TxID)
	}
	if err := s.save(&a); err != nil {
		return err
	}
	kept := clone(&a)
	s.audits[a.TxID] = &kept
	return nil
}

// Queued lists the audits without a verdict, in the order accepted.
func (s *Store) Queued() []Audit {
	s.mu.Lock()
	defer s.mu.Unlock()
	var queued []Audit
	for _, a := range s.audits {
		if a.State == Queued {
			queued = append(queued, clone(a))
		}
	}
	sort.Slice(queued, func(i, j int) bool { return queued[i].Number < queued[j].Number })
	return queued
}

func (s *Store) save(a *Audit) error {
	raw, err := json.Marshal(a)
	if err != nil {
		return fmt.Errorf("audits: %w", err)
	}
	if err := outbox.WriteFile(filepath.Join(s.dir, a.TxID+".json"), raw, 0o600); err != nil {
		return fmt.Errorf("audits: %w", err)
	}
	return nil
}
