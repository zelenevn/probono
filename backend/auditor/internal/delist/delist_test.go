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
	"strings"
	"sync"
	"testing"
	"time"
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

func TestRunnerRetriesUntilDone(t *testing.T) {
	f := &flaky{failures: 1 << 30}
	r := NewRunner([]Delister{f}, slog.New(slog.NewTextHandler(io.Discard, nil)), time.Millisecond, 4*time.Millisecond)
	if got := r.Actions("a.eth"); len(got) != 0 {
		t.Errorf("actions before Enqueue = %+v", got)
	}
	r.Enqueue("a.eth")
	if got := r.Actions("a.eth"); !reflect.DeepEqual(got, []Action{{Action: "flaky", State: Pending}}) {
		t.Errorf("actions = %+v", got)
	}
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() { r.Run(ctx); close(done) }()
	defer func() { cancel(); <-done }()

	wait := func(what string, ok func([]Action) bool) {
		t.Helper()
		deadline := time.Now().Add(5 * time.Second)
		for !ok(r.Actions("a.eth")) {
			if time.Now().After(deadline) {
				t.Fatalf("timed out waiting for %s: %+v", what, r.Actions("a.eth"))
			}
			time.Sleep(time.Millisecond)
		}
	}
	wait("a failure", func(a []Action) bool { return a[0].State == Failed && a[0].Error == "resolver unreachable" })
	f.mu.Lock()
	f.failures = 2
	f.mu.Unlock()
	wait("success", func(a []Action) bool { return a[0].State == Done && a[0].Error == "" })

	// Done is final, and a second Enqueue does not start it again.
	f.mu.Lock()
	calls := len(f.calls)
	f.mu.Unlock()
	r.Enqueue("a.eth")
	time.Sleep(20 * time.Millisecond)
	f.mu.Lock()
	defer f.mu.Unlock()
	if len(f.calls) != calls {
		t.Errorf("the action ran again after it was done: %d calls, then %d", calls, len(f.calls))
	}
}
