package delist

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"os"
	"path/filepath"
	"reflect"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/zelenevn/probono/backend/auditor/internal/store"
)

const names = `{
  "block": 9000001,
  "providers": {
    "cheat.providers.probono.eth": {"account": "0.0.2002", "status": "active", "note": "a <b> & c", "limit": 1.50},
    "honest.providers.probono.eth": {"account": "0.0.2001", "status": "active"}
  },
  "comment": "kept"
}`

func TestNamesFile(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "names.json")
	if err := os.WriteFile(path, []byte(names), 0o640); err != nil {
		t.Fatal(err)
	}
	n := &NamesFile{Path: path}
	if err := n.Delist(context.Background(), "cheat.providers.probono.eth"); err != nil {
		t.Fatal(err)
	}
	raw, _ := os.ReadFile(path)
	var got, want map[string]any
	if err := json.Unmarshal(raw, &got); err != nil {
		t.Fatalf("the file is not JSON: %s", raw)
	}
	json.Unmarshal([]byte(strings.Replace(names, `"status": "active", "note"`, `"status": "delisted", "note"`, 1)), &want)
	if !reflect.DeepEqual(got, want) {
		t.Errorf("file = %s", raw)
	}
	// Values keep their spelling.
	if !strings.Contains(string(raw), `"a <b> & c"`) || !strings.Contains(string(raw), `1.50`) {
		t.Errorf("a value was rewritten: %s", raw)
	}
	if info, _ := os.Stat(path); info.Mode().Perm() != 0o640 {
		t.Errorf("mode = %v", info.Mode().Perm())
	}
	if files, _ := os.ReadDir(dir); len(files) != 1 {
		t.Errorf("%d files left in the directory", len(files))
	}

	// Again: nothing to do, the file is not written.
	before, _ := os.Stat(path)
	if err := n.Delist(context.Background(), "cheat.providers.probono.eth"); err != nil {
		t.Fatal(err)
	}
	if after, _ := os.Stat(path); !after.ModTime().Equal(before.ModTime()) {
		t.Error("the file was written a second time")
	}
	// A provider the file does not list has nothing to delist.
	if err := n.Delist(context.Background(), "other.providers.probono.eth"); err != nil {
		t.Errorf("unlisted provider: %v", err)
	}
	if again, _ := os.ReadFile(path); string(again) != string(raw) {
		t.Error("the file changed for a provider it does not list")
	}
}

func TestNamesFileErrors(t *testing.T) {
	dir := t.TempDir()
	for name, content := range map[string]string{
		"not JSON":              `nope`,
		"not an object":         `[]`,
		"no providers":          `{"block":1}`,
		"providers is a list":   `{"providers":[]}`,
		"the entry is a string": `{"providers":{"a.eth":"x"}}`,
	} {
		path := filepath.Join(dir, "names.json")
		os.WriteFile(path, []byte(content), 0o600)
		if err := (&NamesFile{Path: path}).Delist(context.Background(), "a.eth"); err == nil {
			t.Errorf("%s: no error", name)
		}
		if after, _ := os.ReadFile(path); string(after) != content {
			t.Errorf("%s: the file was changed", name)
		}
	}
	if err := (&NamesFile{Path: filepath.Join(dir, "none.json")}).Delist(context.Background(), "a.eth"); err == nil {
		t.Error("a missing file gave no error")
	}
}

// flaky fails a number of times, then succeeds.
type flaky struct {
	mu       sync.Mutex
	failures int
	calls    []string
}

func (*flaky) Name() string { return "flaky" }

func (f *flaky) Delist(_ context.Context, provider string) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.calls = append(f.calls, provider)
	if f.failures > 0 {
		f.failures--
		return errors.New("resolver unreachable")
	}
	return nil
}

// table is the delisting_actions table in memory.
type table struct {
	mu       sync.Mutex
	actions  []*store.Action
	due      map[*store.Action]time.Time
	backoffs []time.Duration
}

func (t *table) DueActions(context.Context) ([]store.Action, error) {
	t.mu.Lock()
	defer t.mu.Unlock()
	var due []store.Action
	for _, a := range t.actions {
		if a.State != store.ActionDone && !time.Now().Before(t.due[a]) {
			due = append(due, *a)
		}
	}
	return due, nil
}

func (t *table) find(provider, action string) *store.Action {
	for _, a := range t.actions {
		if a.Provider == provider && a.Action == action {
			return a
		}
	}
	return nil
}

func (t *table) ActionSucceeded(_ context.Context, provider, action string) error {
	t.mu.Lock()
	defer t.mu.Unlock()
	a := t.find(provider, action)
	a.State, a.Error = store.ActionDone, ""
	return nil
}

func (t *table) ActionFailed(_ context.Context, provider, action, reason string, backoff time.Duration) error {
	t.mu.Lock()
	defer t.mu.Unlock()
	a := t.find(provider, action)
	a.State, a.Error = store.ActionFailed, reason
	a.Attempts++
	t.due[a] = time.Now().Add(backoff)
	t.backoffs = append(t.backoffs, backoff)
	return nil
}

func (t *table) ActionWaiting(_ context.Context, provider, action, note string, wait time.Duration) error {
	t.mu.Lock()
	defer t.mu.Unlock()
	a := t.find(provider, action)
	a.State, a.Error = store.ActionPending, note
	t.due[a] = time.Now().Add(wait)
	return nil
}

func (t *table) get(provider, action string) store.Action {
	t.mu.Lock()
	defer t.mu.Unlock()
	return *t.find(provider, action)
}

func TestRunnerRetriesUntilDone(t *testing.T) {
	f := &flaky{failures: 3}
	actions := &table{due: map[*store.Action]time.Time{}, actions: []*store.Action{
		{Provider: "a.eth", Action: "flaky", State: store.ActionPending},
		// An action of a delister that is not configured now: left alone.
		{Provider: "a.eth", Action: "ens", State: store.ActionPending},
	}}
	r := NewRunner([]Delister{f}, actions, slog.New(slog.NewTextHandler(io.Discard, nil)), time.Millisecond, time.Millisecond, 3*time.Millisecond)
	if got := r.Names(); len(got) != 1 || got[0] != "flaky" {
		t.Errorf("Names = %v", got)
	}
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() { r.Run(ctx); close(done) }()
	defer func() { cancel(); <-done }()

	deadline := time.Now().Add(5 * time.Second)
	for actions.get("a.eth", "flaky").State != store.ActionDone {
		if time.Now().After(deadline) {
			t.Fatalf("timed out: %+v", actions.get("a.eth", "flaky"))
		}
		time.Sleep(time.Millisecond)
	}
	got := actions.get("a.eth", "flaky")
	if got.Attempts != 3 || got.Error != "" {
		t.Errorf("action = %+v", got)
	}
	// 1 ms, 2 ms, then capped at 3 ms.
	actions.mu.Lock()
	backoffs := actions.backoffs
	actions.mu.Unlock()
	if !reflect.DeepEqual(backoffs, []time.Duration{time.Millisecond, 2 * time.Millisecond, 3 * time.Millisecond}) {
		t.Errorf("backoffs = %v", backoffs)
	}

	// Done is final.
	time.Sleep(20 * time.Millisecond)
	f.mu.Lock()
	defer f.mu.Unlock()
	if len(f.calls) != 4 {
		t.Errorf("%d calls, want 4: three failures and the success", len(f.calls))
	}
	if other := actions.get("a.eth", "ens"); other.State != store.ActionPending || other.Attempts != 0 {
		t.Errorf("the action without a delister = %+v", other)
	}
}

// slow is a delister that is under way for a while, then fails for good,
// and backs off further than the runner.
type slow struct {
	mu      sync.Mutex
	waiting int
	calls   int
}

func (*slow) Name() string              { return "slow" }
func (*slow) MaxBackoff() time.Duration { return 8 * time.Millisecond }

func (s *slow) Delist(context.Context, string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.calls++
	if s.waiting > 0 {
		s.waiting--
		return &Waiting{For: "transaction 0xabc is sent and not mined yet"}
	}
	return errors.New("missing role")
}

func TestRunnerWaitsWithoutCountingAFailureAndBacksOffFurtherForASlowAction(t *testing.T) {
	s := &slow{waiting: 2}
	actions := &table{due: map[*store.Action]time.Time{}, actions: []*store.Action{
		{Provider: "a.eth", Action: "slow", State: store.ActionPending},
	}}
	r := NewRunner([]Delister{s}, actions, slog.New(slog.NewTextHandler(io.Discard, nil)), time.Millisecond, time.Millisecond, 3*time.Millisecond)
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() { r.Run(ctx); close(done) }()
	defer func() { cancel(); <-done }()

	// While it waits: pending, the note says for what, no failure counted.
	deadline := time.Now().Add(5 * time.Second)
	for actions.get("a.eth", "slow").Error == "" {
		if time.Now().After(deadline) {
			t.Fatal("timed out before the first try")
		}
		time.Sleep(100 * time.Microsecond)
	}
	if got := actions.get("a.eth", "slow"); got.Attempts == 0 && (got.State != store.ActionPending || !strings.Contains(got.Error, "not mined yet")) {
		t.Errorf("the waiting action = %+v", got)
	}
	for actions.get("a.eth", "slow").Attempts < 5 {
		if time.Now().After(deadline) {
			t.Fatalf("timed out: %+v", actions.get("a.eth", "slow"))
		}
		time.Sleep(time.Millisecond)
	}
	got := actions.get("a.eth", "slow")
	if got.State != store.ActionFailed || got.Error != "missing role" {
		t.Errorf("action = %+v", got)
	}
	// 1, 2, 4 ms, then the delister's own 8 ms, not the runner's 3.
	actions.mu.Lock()
	backoffs := slices.Clone(actions.backoffs[:5])
	actions.mu.Unlock()
	ms := time.Millisecond
	if !reflect.DeepEqual(backoffs, []time.Duration{ms, 2 * ms, 4 * ms, 8 * ms, 8 * ms}) {
		t.Errorf("backoffs = %v", backoffs)
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.calls < 7 {
		t.Errorf("%d calls, want the two that waited and five failures", s.calls)
	}
}
