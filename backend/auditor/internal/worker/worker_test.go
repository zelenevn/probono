package worker

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"net/http"
	"reflect"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/zelenevn/probono/backend/auditor/internal/fake"
	"github.com/zelenevn/probono/backend/auditor/internal/reference"
	"github.com/zelenevn/probono/backend/auditor/internal/store"
	"github.com/zelenevn/probono/backend/auditor/rating"
	"github.com/zelenevn/probono/packages/shared"
)

const (
	honest        = "honest.providers.probono.eth"
	honestAccount = "0.0.2001"
	answer        = "Paris is the capital of France."
	otherModel    = "cdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcd"
)

var quiet = slog.New(slog.NewTextHandler(io.Discard, nil))

func open(t *testing.T) (*store.Store, context.Context) {
	t.Helper()
	databaseURL := fake.Database(t)
	ctx, cancel := context.WithTimeout(context.Background(), 60*time.Second)
	t.Cleanup(cancel)
	s, err := store.Connect(ctx, databaseURL)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(s.Close)
	if _, err := s.Migrate(ctx); err != nil {
		t.Fatal(err)
	}
	if err := s.SyncProviders(ctx, map[string]string{honest: honestAccount}); err != nil {
		t.Fatal(err)
	}
	return s, ctx
}

// accept stores the audit of call n for a model, as the auditor would.
func accept(t *testing.T, s *store.Store, ctx context.Context, n int, modelHash string) fake.Call {
	t.Helper()
	c := fake.NewCall(t, n, honest, honestAccount, answer)
	c.Receipt.ModelHash = modelHash
	raw, _ := json.Marshal(c.Request)
	request, err := shared.CanonicalRequestJSON(raw)
	if err != nil {
		t.Fatal(err)
	}
	receipt, err := shared.EncodeMessage(c.Receipt)
	if err != nil {
		t.Fatal(err)
	}
	created, err := s.AddAudit(ctx, store.NewAudit{
		TxID: c.TxID, Provider: honest, Payee: honestAccount, Model: fake.Model, ModelHash: modelHash,
		Request: []byte(request), Response: []byte(c.Response), Receipt: receipt, ResHash: c.Receipt.ResHash,
	})
	if err != nil || !created {
		t.Fatalf("AddAudit = %v, %v", created, err)
	}
	return c
}

// start runs a worker until the test ends. edit changes its options.
func start(t *testing.T, id string, queue Queue, ref Reference, models map[string]string, edit func(*Options)) (stop func()) {
	t.Helper()
	opt := Options{
		ID: id, Models: models, Queue: queue, Reference: ref,
		ReferenceTimeout: 2 * time.Second, Lease: 30 * time.Second, Log: quiet,
		Poll: 2 * time.Millisecond, Heartbeat: 5 * time.Millisecond,
		MinBackoff: 20 * time.Millisecond, MaxBackoff: 80 * time.Millisecond,
	}
	if edit != nil {
		edit(&opt)
	}
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() { New(opt).Run(ctx); close(done) }()
	var once sync.Once
	stop = func() { once.Do(func() { cancel(); <-done }) }
	t.Cleanup(stop)
	return stop
}

// results reads what the workers stored, in the order stored, by settling
// it: the worker's rows are facts, the audit shows them with the auditor's
// own "match".
func settled(t *testing.T, s *store.Store, ctx context.Context, txID string) store.Audit {
	t.Helper()
	ids, err := s.Unsettled(ctx, 100)
	if err != nil {
		t.Fatal(err)
	}
	for _, id := range ids {
		if _, err := s.Settle(ctx, id, nil); err != nil {
			t.Fatal(err)
		}
	}
	a, ok, err := s.Audit(ctx, txID)
	if err != nil || !ok {
		t.Fatal(ok, err)
	}
	return a
}

func audit(t *testing.T, s *store.Store, ctx context.Context, txID string) store.Audit {
	t.Helper()
	a, ok, err := s.Audit(ctx, txID)
	if err != nil || !ok {
		t.Fatal(ok, err)
	}
	return a
}

func waiting(t *testing.T, s *store.Store, ctx context.Context) int {
	t.Helper()
	ids, err := s.Unsettled(ctx, 100)
	if err != nil {
		t.Fatal(err)
	}
	return len(ids)
}

var models = map[string]string{fake.ModelHash: fake.ReferenceModel}

func TestRunsTheRequestAndStoresFacts(t *testing.T) {
	s, ctx := open(t)
	ref := fake.NewReference(t)
	ref.Script(func(int, fake.ChatRequest) (int, string) { return 200, fake.Content(answer) })
	c := accept(t, s, ctx, 1, fake.ModelHash)
	start(t, "w1", s, reference.New(ref.URL, "ref-key", http.DefaultClient), models, nil)

	fake.Eventually(t, "the result", func() bool { return waiting(t, s, ctx) == 1 })
	// The worker stored facts and decided nothing: no verdict, no score, no
	// message, until the auditor settles.
	if a := audit(t, s, ctx, c.TxID); a.State != store.Running || a.Verdict != "" {
		t.Errorf("the audit before it is settled = %+v", a)
	}
	if p, _, _ := s.Provider(ctx, honest); p.Score != rating.Start {
		t.Errorf("the worker moved the score: %+v", p)
	}
	if rows, _ := s.Outbox(ctx); len(rows) != 0 {
		t.Errorf("the worker queued %d messages", len(rows))
	}

	a := settled(t, s, ctx, c.TxID)
	if a.Verdict != "pass" || *a.Similarity != 1000 || a.Metric != "word-levenshtein" ||
		!slices.Equal(a.Runs, []store.Run{{Match: true, Similarity: 1000, ResHash: c.Receipt.ResHash}}) {
		t.Errorf("audit = %+v", a)
	}

	// One run, with the request's own output limit and the worker's name
	// for the model.
	requests := ref.Requests()
	if len(requests) != 1 {
		t.Fatalf("%d reference runs, want 1", len(requests))
	}
	want := map[string]any{
		"model":       fake.ReferenceModel,
		"messages":    []any{map[string]any{"role": "user", "content": "question <1> & more"}},
		"seed":        float64(1001),
		"temperature": float64(0),
		"max_tokens":  float64(c.Request.MaxTokens),
		"stream":      false,
	}
	if !reflect.DeepEqual(requests[0].Body, want) {
		t.Errorf("reference request = %v\nwant %v", requests[0].Body, want)
	}
	if requests[0].Authorization != "Bearer ref-key" {
		t.Errorf("Authorization = %q", requests[0].Authorization)
	}
	// It said it is alive, with its models.
	queues, _ := s.Queues(ctx)
	if q := queues[fake.ModelHash]; q.WorkersAlive != 1 || q.WorkerSeen == nil {
		t.Errorf("the model's queue = %+v", q)
	}
}

func TestASecondRunOnlyAfterAMismatch(t *testing.T) {
	s, ctx := open(t)
	ref := fake.NewReference(t)
	// Call 1: wrong, then right. Call 2: wrong twice, the second closer.
	ref.Script(func(n int, _ fake.ChatRequest) (int, string) {
		switch n {
		case 1:
			return 200, fake.Content("Something else entirely.")
		case 2:
			return 200, fake.Content(answer)
		case 3:
			return 200, fake.Content("Lyon is a city in France.")
		}
		return 200, fake.Content("Paris is the capital of Spain.")
	})
	first := accept(t, s, ctx, 1, fake.ModelHash)
	second := accept(t, s, ctx, 2, fake.ModelHash)
	start(t, "w1", s, reference.New(ref.URL, "", http.DefaultClient), models, nil)
	fake.Eventually(t, "two results", func() bool { return waiting(t, s, ctx) == 2 })

	a := settled(t, s, ctx, first.TxID)
	if a.Verdict != "pass" || len(a.Runs) != 2 || a.Runs[0].Match || !a.Runs[1].Match || *a.Similarity != 1000 {
		t.Errorf("mismatch then match = %+v", a)
	}
	// 6 words, 1 differs: 1000 - 167 = 833 is the better of the two.
	b := audit(t, s, ctx, second.TxID)
	if b.Verdict != "fail" || len(b.Runs) != 2 || b.Runs[0].Match || b.Runs[1].Match ||
		b.Runs[0].Similarity >= b.Runs[1].Similarity || b.Runs[1].Similarity != 833 || *b.Similarity != 833 {
		t.Errorf("two mismatches = %+v", b)
	}
	requests := ref.Requests()
	if len(requests) != 4 {
		t.Fatalf("%d reference runs, want exactly 4", len(requests))
	}
	if requests[0].Authorization != "" {
		t.Errorf("Authorization without a key = %q", requests[0].Authorization)
	}
	if ref.Overlap() != 1 {
		t.Errorf("%d reference runs at once", ref.Overlap())
	}
}

func TestAReferenceFailureIsNeverAVerdict(t *testing.T) {
	failures := map[string]func(int, fake.ChatRequest) (int, string){
		"HTTP 500":           func(int, fake.ChatRequest) (int, string) { return 500, "boom" },
		"model not found":    func(int, fake.ChatRequest) (int, string) { return 404, `{"error":{"message":"model not found"}}` },
		"not JSON":           func(int, fake.ChatRequest) (int, string) { return 200, "<html>" },
		"no choices":         func(int, fake.ChatRequest) (int, string) { return 200, `{"choices":[]}` },
		"content is null":    func(int, fake.ChatRequest) (int, string) { return 200, `{"choices":[{"message":{"content":null}}]}` },
		"an error in a 200":  func(int, fake.ChatRequest) (int, string) { return 200, `{"error":"overloaded"}` },
		"content not a text": func(int, fake.ChatRequest) (int, string) { return 200, `{"choices":[{"message":{"content":5}}]}` },
	}
	for name, broken := range failures {
		t.Run(name, func(t *testing.T) {
			s, ctx := open(t)
			ref := fake.NewReference(t)
			ref.Script(broken)
			c := accept(t, s, ctx, 1, fake.ModelHash)
			start(t, "w1", s, reference.New(ref.URL, "ref-key", http.DefaultClient), models, nil)

			// It is tried again and again, with the attempts counted.
			fake.Eventually(t, "three failed tries", func() bool { return audit(t, s, ctx, c.TxID).Attempts >= 3 })
			a := audit(t, s, ctx, c.TxID)
			if a.Verdict != "" || a.LastError == "" || a.Runs != nil || a.State == store.Settled || a.State == store.Posted {
				t.Errorf("audit = %+v", a)
			}
			if strings.Contains(a.LastError, "ref-key") || strings.Contains(a.LastError, "question") {
				t.Errorf("the error holds the key or the lab's text: %s", a.LastError)
			}
			if waiting(t, s, ctx) != 0 {
				t.Error("a failed try stored a result")
			}
			if p, _, _ := s.Provider(ctx, honest); p.Score != rating.Start || p.Fails != 0 {
				t.Errorf("the score moved: %+v", p)
			}

			// The reference server comes back: the audit gets its result.
			ref.Script(func(int, fake.ChatRequest) (int, string) { return 200, fake.Content(answer) })
			fake.Eventually(t, "the result", func() bool { return waiting(t, s, ctx) == 1 })
			if a := settled(t, s, ctx, c.TxID); a.Verdict != "pass" {
				t.Errorf("after recovery = %+v", a)
			}
		})
	}
}

// recorder is a reference that answers from a script and notes what ran.
type recorder struct {
	mu       sync.Mutex
	seeds    []int64
	models   []string
	inFlight int
	overlap  int
	answer   func(ctx context.Context, model string, request shared.InferenceRequest) (string, error)
}

func (r *recorder) Complete(ctx context.Context, model string, request shared.InferenceRequest) (string, error) {
	r.mu.Lock()
	r.seeds = append(r.seeds, request.Seed)
	r.models = append(r.models, model)
	r.inFlight++
	r.overlap = max(r.overlap, r.inFlight)
	answer := r.answer
	r.mu.Unlock()
	defer func() {
		r.mu.Lock()
		r.inFlight--
		r.mu.Unlock()
	}()
	// Long enough for a second run to overlap, if runs could.
	time.Sleep(3 * time.Millisecond)
	if answer == nil {
		return "Paris is the capital of France.", nil
	}
	return answer(ctx, model, request)
}

func (r *recorder) ran() ([]int64, int) {
	r.mu.Lock()
	defer r.mu.Unlock()
	return slices.Clone(r.seeds), r.overlap
}

func TestOneJobAtATimeOldestFirst(t *testing.T) {
	s, ctx := open(t)
	var calls []fake.Call
	for n := 1; n <= 8; n++ {
		calls = append(calls, accept(t, s, ctx, n, fake.ModelHash))
	}
	ref := &recorder{}
	start(t, "w1", s, ref, models, nil)
	fake.Eventually(t, "eight results", func() bool { return waiting(t, s, ctx) == 8 })
	seeds, overlap := ref.ran()
	if overlap != 1 {
		t.Errorf("%d reference runs at once on one worker", overlap)
	}
	for i, c := range calls {
		if seeds[i] != c.Request.Seed {
			t.Errorf("run %d had seed %d, want %d: not oldest first", i, seeds[i], c.Request.Seed)
		}
	}
}

// Two reference servers, each with its worker and its model, work side by
// side; neither takes the other's jobs.
func TestWorkersOfDifferentModelsRunInParallel(t *testing.T) {
	s, ctx := open(t)
	for n := 1; n <= 6; n++ {
		accept(t, s, ctx, n, fake.ModelHash)
		accept(t, s, ctx, 100+n, otherModel)
	}
	var both atomic.Int32
	var together atomic.Bool
	slow := func(context.Context, string, shared.InferenceRequest) (string, error) {
		if both.Add(1) == 2 {
			together.Store(true)
		}
		time.Sleep(10 * time.Millisecond)
		both.Add(-1)
		return answer, nil
	}
	main, other := &recorder{answer: slow}, &recorder{answer: slow}
	start(t, "main", s, main, models, nil)
	start(t, "other", s, other, map[string]string{otherModel: "other-reference"}, nil)
	fake.Eventually(t, "twelve results", func() bool { return waiting(t, s, ctx) == 12 })

	mainSeeds, mainOverlap := main.ran()
	otherSeeds, otherOverlap := other.ran()
	if mainOverlap != 1 || otherOverlap != 1 {
		t.Errorf("runs at once: %d and %d", mainOverlap, otherOverlap)
	}
	if !together.Load() {
		t.Error("the two workers never ran at the same time")
	}
	if !slices.Equal(mainSeeds, []int64{1001, 1002, 1003, 1004, 1005, 1006}) ||
		!slices.Equal(otherSeeds, []int64{1101, 1102, 1103, 1104, 1105, 1106}) {
		t.Errorf("seeds: main %v, other %v", mainSeeds, otherSeeds)
	}
	if other.models[0] != "other-reference" || main.models[0] != fake.ReferenceModel {
		t.Errorf("model names: %q, %q", main.models[0], other.models[0])
	}
}

// thief is a queue on which the lease is lost at the first extension, as
// when the worker was cut off for longer than its lease and another worker
// took the job.
type thief struct {
	*store.Store
	stolen, released, stored atomic.Int32
}

func (q *thief) Extend(ctx context.Context, worker string, auditID int64, lease time.Duration) (bool, error) {
	q.stolen.Add(1)
	return false, nil
}

func (q *thief) Release(ctx context.Context, worker string, auditID int64, reason string, backoff time.Duration) (bool, error) {
	q.released.Add(1)
	return q.Store.Release(ctx, worker, auditID, reason, backoff)
}

func (q *thief) StoreResult(ctx context.Context, worker string, auditID int64, runs []store.RunFact, metric string) (bool, error) {
	q.stored.Add(1)
	return q.Store.StoreResult(ctx, worker, auditID, runs, metric)
}

func TestALostLeaseStopsTheRun(t *testing.T) {
	s, ctx := open(t)
	c := accept(t, s, ctx, 1, fake.ModelHash)
	stopped := make(chan struct{}, 8)
	ref := &recorder{answer: func(ctx context.Context, _ string, _ shared.InferenceRequest) (string, error) {
		// A model that would run for a long time: only the lost lease
		// ends it.
		select {
		case <-ctx.Done():
			stopped <- struct{}{}
			return "", ctx.Err()
		case <-time.After(10 * time.Second):
			return answer, nil
		}
	}}
	queue := &thief{Store: s}
	start(t, "w1", queue, ref, models, func(o *Options) { o.Lease = 60 * time.Millisecond })
	select {
	case <-stopped:
	case <-time.After(5 * time.Second):
		t.Fatal("the run went on after the lease was lost")
	}
	time.Sleep(20 * time.Millisecond)
	// The run is dropped: no result, and no release either, since the job
	// is not this worker's to give back.
	if queue.stored.Load() != 0 || queue.released.Load() != 0 {
		t.Errorf("after a lost lease: %d results stored, %d releases", queue.stored.Load(), queue.released.Load())
	}
	if a := audit(t, s, ctx, c.TxID); a.Verdict != "" || a.Attempts != 0 {
		t.Errorf("audit = %+v", a)
	}
}

func TestTheLeaseIsExtendedWhileTheModelRuns(t *testing.T) {
	s, ctx := open(t)
	c := accept(t, s, ctx, 1, fake.ModelHash)
	release := make(chan struct{})
	ref := &recorder{answer: func(context.Context, string, shared.InferenceRequest) (string, error) {
		<-release
		return answer, nil
	}}
	// The run takes five leases.
	start(t, "slow", s, ref, models, func(o *Options) { o.Lease = 150 * time.Millisecond })
	fake.Eventually(t, "the claim", func() bool { return audit(t, s, ctx, c.TxID).Worker == "slow" })
	deadline := time.Now().Add(750 * time.Millisecond)
	for time.Now().Before(deadline) {
		if job, err := s.Claim(ctx, "fast", []string{fake.ModelHash}, time.Minute); err != nil || job != nil {
			t.Fatalf("another worker claimed a job that is running: %+v, %v", job, err)
		}
		time.Sleep(20 * time.Millisecond)
	}
	close(release)
	fake.Eventually(t, "the result", func() bool { return waiting(t, s, ctx) == 1 })
	if a := settled(t, s, ctx, c.TxID); a.Verdict != "pass" {
		t.Errorf("audit = %+v", a)
	}
}

func TestAStoppingWorkerGivesItsJobBack(t *testing.T) {
	s, ctx := open(t)
	c := accept(t, s, ctx, 1, fake.ModelHash)
	running := make(chan struct{}, 1)
	ref := &recorder{answer: func(ctx context.Context, _ string, _ shared.InferenceRequest) (string, error) {
		running <- struct{}{}
		<-ctx.Done()
		return "", errors.New("the request was cut off")
	}}
	stop := start(t, "w1", s, ref, models, nil)
	<-running
	stop()
	// Ready at once for another worker, and no attempt counted: nothing
	// failed.
	a := audit(t, s, ctx, c.TxID)
	if a.State != store.Accepted || a.Attempts != 0 || a.LastError != "" || a.Worker != "" {
		t.Errorf("audit = %+v", a)
	}
	job, err := s.Claim(ctx, "w2", []string{fake.ModelHash}, time.Minute)
	if err != nil || job == nil || job.TxID != c.TxID {
		t.Errorf("Claim after the worker stopped = %+v, %v", job, err)
	}
}

func TestBackoffGrows(t *testing.T) {
	s, ctx := open(t)
	c := accept(t, s, ctx, 1, fake.ModelHash)
	var times []time.Time
	var mu sync.Mutex
	ref := &recorder{answer: func(context.Context, string, shared.InferenceRequest) (string, error) {
		mu.Lock()
		times = append(times, time.Now())
		mu.Unlock()
		return "", errors.New("reference: HTTP 503")
	}}
	start(t, "w1", s, ref, models, func(o *Options) { o.MinBackoff, o.MaxBackoff = 40*time.Millisecond, 100*time.Millisecond })
	fake.Eventually(t, "four tries", func() bool { return audit(t, s, ctx, c.TxID).Attempts >= 4 })
	mu.Lock()
	defer mu.Unlock()
	// 40 ms, 80 ms, then capped at 100 ms: never sooner.
	for i, want := range []time.Duration{40, 80, 100} {
		if gap := times[i+1].Sub(times[i]); gap < want*time.Millisecond {
			t.Errorf("try %d came %s after the one before, want at least %d ms", i+2, gap, want)
		}
	}
	if a := audit(t, s, ctx, c.TxID); a.LastError != "reference: HTTP 503" {
		t.Errorf("LastError = %q", a.LastError)
	}
}
