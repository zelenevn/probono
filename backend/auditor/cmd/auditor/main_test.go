package main

import (
	"context"
	"encoding/json"
	"io"
	"log/slog"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/zelenevn/probono/backend/auditor/internal/config"
	"github.com/zelenevn/probono/backend/auditor/internal/fake"
	"github.com/zelenevn/probono/backend/auditor/internal/reference"
	"github.com/zelenevn/probono/backend/auditor/internal/registry"
	"github.com/zelenevn/probono/backend/auditor/internal/service"
	"github.com/zelenevn/probono/backend/auditor/internal/store"
	"github.com/zelenevn/probono/backend/auditor/internal/worker"
	"github.com/zelenevn/probono/packages/shared"
)

const (
	honest        = "honest.providers.probono.eth"
	honestAccount = "0.0.2001"
	cheat         = "cheat.providers.probono.eth"
	cheatAccount  = "0.0.2002"
	answer        = "Paris is the capital of France."
	// The cheat's calls are numbered from here, so the reference server can
	// tell them by their seed.
	cheatCalls = 100
)

const namesFile = `{
  "block": 9000001,
  "providers": {
    "cheat.providers.probono.eth": {"account": "0.0.2002", "status": "active"},
    "honest.providers.probono.eth": {"account": "0.0.2001", "status": "active"}
  }
}`

var (
	quiet = slog.New(slog.NewTextHandler(io.Discard, nil))
	fast  = tuning{poll: 2 * time.Millisecond, minBackoff: 5 * time.Millisecond, maxBackoff: 20 * time.Millisecond}
)

// world is everything around the auditor: the database, the ledger with its
// Mirror Node, the indexer, the reference server with its worker, and the
// names file. It outlives a restart of the auditor.
type world struct {
	t          *testing.T
	ledger     *fake.Ledger
	indexer    *fake.Indexer
	ref        *fake.Reference
	mirrorDown bool
	cfg        config.Config
}

func newWorld(t *testing.T) *world {
	databaseURL := fake.Database(t)
	w := &world{t: t, ledger: fake.NewLedger(), indexer: fake.NewIndexer(t), ref: fake.NewReference(t)}
	// The honest provider served the reference model; the cheat served
	// something that answers differently.
	w.ref.Script(func(_ int, request fake.ChatRequest) (int, string) {
		if seed, _ := request.Body["seed"].(float64); seed >= 1000+cheatCalls {
			return 200, fake.Content("The capital of France is Paris, a city on the Seine.")
		}
		return 200, fake.Content(answer)
	})
	names := filepath.Join(t.TempDir(), "names.json")
	if err := os.WriteFile(names, []byte(namesFile), 0o600); err != nil {
		t.Fatal(err)
	}
	w.cfg = config.Config{
		DatabaseURL: databaseURL, IndexerURL: w.indexer.URL,
		Network: "hedera:testnet", AccountID: fake.Auditor, ReceiptTopic: fake.Topic,
		MirrorURL: w.ledger.Mirror(t, &w.mirrorDown), NamesFile: names,
	}
	return w
}

var testRegistry = &registry.Registry{
	Models:    map[string]registry.Model{fake.ModelHash: {Name: fake.Model}},
	Providers: map[string]registry.Provider{honest: {Account: honestAccount}, cheat: {Account: cheatAccount}},
}

// running is one run of the auditor.
type running struct {
	w    *world
	api  string
	stop func()
}

func (w *world) start() *running {
	w.t.Helper()
	ctx, cancel := context.WithCancelCause(context.Background())
	a, err := start(ctx, cancel, w.cfg, testRegistry, w.ledger, http.DefaultClient, quiet, fast)
	if err != nil {
		cancel(nil)
		w.t.Fatal(err)
	}
	srv := httptest.NewServer(a.handler)
	stopped := false
	r := &running{w: w, api: srv.URL}
	r.stop = func() {
		if stopped {
			return
		}
		stopped = true
		srv.Close()
		cancel(nil)
		a.wait(5 * time.Second)
		a.close()
	}
	w.t.Cleanup(r.stop)
	return r
}

// work starts an auditor-worker for the model on the world's reference
// server, on a database connection of its own, as the binary does.
func (w *world) work(id string) (stop func()) {
	w.t.Helper()
	ctx, cancel := context.WithCancel(context.Background())
	db, err := store.Connect(ctx, w.cfg.DatabaseURL)
	if err != nil {
		cancel()
		w.t.Fatal(err)
	}
	if err := db.WaitForSchema(ctx, 10*time.Second); err != nil {
		cancel()
		w.t.Fatal(err)
	}
	wk := worker.New(worker.Options{
		ID: id, Models: map[string]string{fake.ModelHash: fake.ReferenceModel}, Queue: db,
		Reference:        reference.New(w.ref.URL, "", http.DefaultClient),
		ReferenceTimeout: 5 * time.Second, Lease: 30 * time.Second, Log: quiet,
		Poll: 2 * time.Millisecond, Heartbeat: 10 * time.Millisecond,
	})
	done := make(chan struct{})
	go func() { wk.Run(ctx); close(done) }()
	stopped := false
	stop = func() {
		if stopped {
			return
		}
		stopped = true
		cancel()
		<-done
		db.Close()
	}
	w.t.Cleanup(stop)
	return stop
}

// served makes call n of a provider: paid, receipted and indexed.
func (w *world) served(n int, provider, account, response string) fake.Call {
	c := fake.NewCall(w.t, n, provider, account, response)
	w.indexer.Payment(w.t, c, "matched", fake.Topic)
	return c
}

func (r *running) get(path string, into any) {
	r.w.t.Helper()
	resp, err := http.Get(r.api + path)
	if err != nil {
		r.w.t.Fatal(err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		r.w.t.Fatalf("GET %s = %d", path, resp.StatusCode)
	}
	if err := json.NewDecoder(resp.Body).Decode(into); err != nil {
		r.w.t.Fatal(err)
	}
}

// post reports a call and returns the status and the error code, if any.
func (r *running) post(c fake.Call) (int, string) {
	r.w.t.Helper()
	resp, err := http.Post(r.api+"/audits", "application/json", strings.NewReader(c.Body(r.w.t)))
	if err != nil {
		r.w.t.Fatal(err)
	}
	defer resp.Body.Close()
	var body struct{ Error struct{ Code string } }
	json.NewDecoder(resp.Body).Decode(&body)
	return resp.StatusCode, body.Error.Code
}

func (r *running) report(c fake.Call) {
	r.w.t.Helper()
	if status, code := r.post(c); status != http.StatusAccepted {
		r.w.t.Fatalf("POST /audits for %s = %d %s", c.TxID, status, code)
	}
}

func (r *running) audit(txID string) service.AuditView {
	var body struct{ Audit service.AuditView }
	r.get("/audits/"+txID, &body)
	return body.Audit
}

// decided waits until the audit has its verdict; posted says whether its
// message must be on the topic too.
func (r *running) decided(c fake.Call, verdict string, posted bool) {
	r.w.t.Helper()
	fake.Eventually(r.w.t, "the verdict on "+c.TxID, func() bool {
		a := r.audit(c.TxID)
		return a.Verdict != nil && (!posted || a.State == store.Posted)
	})
	if a := r.audit(c.TxID); *a.Verdict != verdict {
		r.w.t.Errorf("%s: verdict %s, want %s", c.TxID, *a.Verdict, verdict)
	}
}

// score is a provider without what a restart may change: where a message is
// and how far the actions are.
type score struct {
	Provider string
	Score    int
	Passes   int
	Fails    int
	Delisted bool
	Reason   string
}

func (r *running) providers() map[string]service.ProviderView {
	var body struct{ Providers []service.ProviderView }
	r.get("/providers", &body)
	out := make(map[string]service.ProviderView)
	for _, p := range body.Providers {
		out[p.Provider] = p
	}
	return out
}

func (r *running) scores() []score {
	var body struct{ Providers []service.ProviderView }
	r.get("/providers", &body)
	var out []score
	for _, p := range body.Providers {
		s := score{Provider: p.Provider, Score: p.Score, Passes: p.Passes, Fails: p.Fails, Delisted: p.Delisted}
		if p.Delisting != nil {
			s.Reason = p.Delisting.Reason
		}
		out = append(out, s)
	}
	return out
}

func (w *world) nameStatus(provider string) string {
	raw, err := os.ReadFile(w.cfg.NamesFile)
	if err != nil {
		w.t.Fatal(err)
	}
	var file struct {
		Block     int
		Providers map[string]struct{ Account, Status string }
	}
	if err := json.Unmarshal(raw, &file); err != nil || file.Block != 9000001 {
		w.t.Fatalf("names file: %v: %s", err, raw)
	}
	return file.Providers[provider].Status
}

// types lists the message types the auditor posted, in topic order.
func (w *world) types() []string {
	var out []string
	for _, raw := range w.ledger.By(fake.Auditor) {
		message, err := shared.DecodeMessage([]byte(raw))
		if err != nil {
			w.t.Fatalf("the auditor posted an invalid message: %v: %s", err, raw)
		}
		out = append(out, message.MessageType())
	}
	return out
}

func TestHonestProviderKeepsItsScoreAndACheatIsDelisted(t *testing.T) {
	w := newWorld(t)
	r := w.start()
	// Two workers on the same model: jobs are shared out, never doubled.
	w.work("w1")
	w.work("w2")

	// The honest provider passes every audit.
	for n := 1; n <= 5; n++ {
		c := w.served(n, honest, honestAccount, answer)
		r.report(c)
		r.decided(c, "pass", true)
	}
	if got := r.providers()[honest]; got.Score != 65 || got.Passes != 5 || got.Fails != 0 || got.Delisted || got.Delisting != nil {
		t.Errorf("honest = %+v", got)
	}

	// The cheat answered from another model: the reference never agrees.
	first := w.served(cheatCalls+1, cheat, cheatAccount, "Paris.")
	r.report(first)
	r.decided(first, "fail", true)
	if got := r.providers()[cheat]; got.Score != 40 || got.Delisted {
		t.Errorf("cheat after one fail = %+v", got)
	}
	if w.nameStatus(cheat) != "active" {
		t.Error("the cheat is delisted in the names file after one fail")
	}
	second := w.served(cheatCalls+2, cheat, cheatAccount, "Paris.")
	r.report(second)
	r.decided(second, "fail", true)

	fake.Eventually(t, "the delisting to be posted and carried out", func() bool {
		d := r.providers()[cheat].Delisting
		return d != nil && d.Message == service.MessagePosted && len(d.Actions) == 1 && d.Actions[0].State == "done"
	})
	got := r.providers()[cheat]
	reason := "score 20 after failed audit " + second.TxID
	if got.Score != 20 || got.Fails != 2 || !got.Delisted || got.Delisting.Reason != reason || got.Delisting.Actions[0].Action != "names-file" {
		t.Errorf("cheat = %+v, %+v", got, got.Delisting)
	}
	if w.nameStatus(cheat) != "delisted" || w.nameStatus(honest) != "active" {
		t.Errorf("names file: cheat %q, honest %q", w.nameStatus(cheat), w.nameStatus(honest))
	}
	// Seven results, then exactly one provider.delisted.
	want := append(slices.Repeat([]string{"audit.result"}, 7), "provider.delisted")
	if got := w.types(); !slices.Equal(got, want) {
		t.Errorf("posted %v", got)
	}
	last := w.ledger.By(fake.Auditor)[7]
	if last != `{"provider":"`+cheat+`","reason":"`+reason+`","type":"provider.delisted","v":1}` {
		t.Errorf("provider.delisted = %s", last)
	}
	// Each audit ran once: five single runs and two double ones.
	if n := len(w.ref.Requests()); n != 5+2*2 {
		t.Errorf("%d reference runs, want 9", n)
	}

	// The cheat gets no further audits; the honest provider is untouched.
	third := w.served(cheatCalls+3, cheat, cheatAccount, "Paris.")
	if status, code := r.post(third); status != http.StatusUnprocessableEntity || code != "provider_delisted" {
		t.Errorf("POST /audits for the delisted cheat = %d %s", status, code)
	}
	if got := r.providers()[honest]; got.Score != 65 || got.Delisted {
		t.Errorf("honest after the cheat's delisting = %+v", got)
	}

	// A restart changes nothing and posts nothing.
	before := r.scores()
	r.stop()
	r = w.start()
	if got := r.scores(); !slices.Equal(got, before) {
		t.Errorf("scores after a restart = %+v\nbefore            %+v", got, before)
	}
	if d := r.providers()[cheat].Delisting; d.Message != service.MessagePosted || len(d.Actions) != 1 || d.Actions[0].State != "done" {
		t.Errorf("the delisting after a restart = %+v", d)
	}
	time.Sleep(50 * time.Millisecond)
	if got := w.types(); !slices.Equal(got, want) {
		t.Errorf("after a restart the topic holds %v", got)
	}
}

func TestRestartBetweenAVerdictAndItsPosting(t *testing.T) {
	w := newWorld(t)
	// The network takes nothing: every verdict stays in the outbox.
	w.ledger.Fail(fake.ErrNetwork)
	// The topic is open: someone else's verdicts and delisting are on it.
	stranger := "0.0.6666"
	for n, message := range []shared.Message{
		shared.AuditResult{V: 1, Type: "audit.result", TxID: "0.0.9001-1796402900-000000900", Provider: honest, Verdict: "fail", Method: service.Method},
		shared.AuditResult{V: 1, Type: "audit.result", TxID: "0.0.9001-1796402901-000000901", Provider: honest, Verdict: "fail", Method: service.Method},
		shared.ProviderDelisted{V: 1, Type: "provider.delisted", Provider: honest, Reason: "says a stranger"},
	} {
		raw, err := shared.EncodeMessage(message)
		if err != nil {
			t.Fatal(n, err)
		}
		w.ledger.Post(stranger, raw)
	}

	r := w.start()
	stopWorker := w.work("w1")
	calls := []struct {
		call    fake.Call
		verdict string
	}{
		{w.served(1, honest, honestAccount, answer), "pass"},
		{w.served(cheatCalls+1, cheat, cheatAccount, "Paris."), "fail"},
		{w.served(2, honest, honestAccount, answer), "pass"},
		{w.served(cheatCalls+2, cheat, cheatAccount, "Paris."), "fail"},
		{w.served(3, honest, honestAccount, answer), "pass"},
	}
	for _, c := range calls {
		r.report(c.call)
		r.decided(c.call, c.verdict, false)
	}
	before := r.scores()
	want := []score{
		{Provider: cheat, Score: 20, Fails: 2, Delisted: true, Reason: "score 20 after failed audit " + calls[3].call.TxID},
		{Provider: honest, Score: 63, Passes: 3},
	}
	if !slices.Equal(before, want) {
		t.Fatalf("scores before the restart = %+v", before)
	}
	if got := w.ledger.By(fake.Auditor); len(got) != 0 {
		t.Fatalf("posted with the network down: %v", got)
	}
	if got := r.providers()[cheat].Delisting.Message; got != service.MessageQueued {
		t.Errorf("the delisting shows as %s with the network down", got)
	}
	for _, c := range calls {
		if a := r.audit(c.call.TxID); a.State != store.Settled || a.TopicSequence != nil {
			t.Errorf("an audit whose message waits = %+v", a)
		}
	}

	// Stop with six messages unposted, then start on a healed network. No
	// worker runs: nothing is run again.
	r.stop()
	stopWorker()
	w.ledger.Fail(nil)
	r = w.start()
	if got := r.scores(); !slices.Equal(got, before) {
		t.Errorf("scores after the restart = %+v\nbefore             %+v", got, before)
	}
	for _, c := range calls {
		r.decided(c.call, c.verdict, true)
	}
	fake.Eventually(t, "the provider.delisted", func() bool { return len(w.ledger.By(fake.Auditor)) == 6 })

	// Each message once, in the order the verdicts were reached, with the
	// provider.delisted right after the fail that caused it. The stranger's
	// three messages come first on the topic.
	posted := w.ledger.By(fake.Auditor)
	for i, c := range calls {
		wantMessage := `{"method":"rerun-seed-match","provider":"` + c.call.Receipt.Provider + `","txId":"` + c.call.TxID +
			`","type":"audit.result","v":1,"verdict":"` + c.verdict + `"}`
		at := i
		if i == 4 {
			at = 5
		}
		if posted[at] != wantMessage {
			t.Errorf("message %d = %s\nwant %s", at, posted[at], wantMessage)
		}
		if a := r.audit(c.call.TxID); a.TopicSequence == nil || *a.TopicSequence != int64(3+at+1) {
			t.Errorf("%s: topic sequence %v, want %d", c.call.TxID, a.TopicSequence, 3+at+1)
		}
	}
	if !strings.Contains(posted[4], `"type":"provider.delisted"`) || !strings.Contains(posted[4], cheat) {
		t.Errorf("message 4 = %s", posted[4])
	}
	if n := len(w.ref.Requests()); n != 3+2*2 {
		t.Errorf("%d reference runs: an audit was run again after the restart", n)
	}
	fake.Eventually(t, "the names file", func() bool { return w.nameStatus(cheat) == "delisted" })

	// Once more, with everything on the topic.
	r.stop()
	r = w.start()
	if got := r.scores(); !slices.Equal(got, before) {
		t.Errorf("scores after a second restart = %+v", got)
	}
	r.stop()

	// The database is replaced by an empty one. The topic gives the scores
	// back, and "once per payment" still holds.
	w.cfg.DatabaseURL = fake.Database(t)
	r = w.start()
	if got := r.scores(); !slices.Equal(got, before) {
		t.Errorf("scores rebuilt from the topic alone = %+v\nbefore                              %+v", got, before)
	}
	if d := r.providers()[cheat].Delisting; d == nil || d.Message != service.MessagePosted {
		t.Errorf("the delisting after the database was replaced = %+v", d)
	}
	if status, code := r.post(calls[0].call); status != http.StatusConflict || code != "already_audited" {
		t.Errorf("POST /audits for a payment the topic has a result for = %d %s", status, code)
	}
	w.work("w3")
	time.Sleep(50 * time.Millisecond)
	if got := w.ledger.By(fake.Auditor); len(got) != 6 {
		t.Errorf("the topic holds %d messages of the auditor, want 6", len(got))
	}
	if n := len(w.ref.Requests()); n != 7 {
		t.Errorf("%d reference runs, want 7", n)
	}
	if w.nameStatus(cheat) != "delisted" || w.nameStatus(honest) != "active" {
		t.Errorf("names file: cheat %q, honest %q", w.nameStatus(cheat), w.nameStatus(honest))
	}
	// And the auditor goes on from there: a new audit counts on top.
	next := w.served(4, honest, honestAccount, answer)
	r.report(next)
	r.decided(next, "pass", true)
	if got := r.providers()[honest]; got.Score != 64 || got.Passes != 4 {
		t.Errorf("honest after one more pass = %+v", got)
	}
}

func TestASecondAuditorRefusesToStart(t *testing.T) {
	w := newWorld(t)
	r := w.start()
	ctx, cancel := context.WithCancelCause(context.Background())
	defer cancel(nil)
	_, err := start(ctx, cancel, w.cfg, testRegistry, w.ledger, http.DefaultClient, quiet, fast)
	if err == nil || !strings.Contains(err.Error(), "another auditor is running") {
		t.Fatalf("a second auditor on the database: %v", err)
	}
	if strings.Contains(err.Error(), "postgres://") {
		t.Errorf("the error holds the database URL: %v", err)
	}
	// The first goes on working.
	w.work("w1")
	c := w.served(1, honest, honestAccount, answer)
	r.report(c)
	r.decided(c, "pass", true)

	// When it stops, another can take over.
	r.stop()
	w.start()
}

// migrate prepares the schema and nothing else: no binding, so the first
// auditor binds as on a new database. It refuses while an auditor runs.
func TestMigrateOnly(t *testing.T) {
	databaseURL := fake.Database(t)
	ctx := context.Background()
	if err := migrate(ctx, databaseURL, quiet); err != nil {
		t.Fatal(err)
	}
	db, err := store.Connect(ctx, databaseURL)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	if version, err := db.Version(ctx); err != nil || version != store.SchemaVersion {
		t.Errorf("Version after migrate = %d, %v; want %d", version, err, store.SchemaVersion)
	}
	if err := migrate(ctx, databaseURL, quiet); err != nil {
		t.Errorf("a second migrate: %v", err)
	}
	if err := db.Bind(ctx, "hedera:testnet", "0.0.1", "0.0.2"); err != nil {
		t.Errorf("Bind after migrate: %v", err)
	}
	lock, err := db.LockAuditor(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer lock.Release()
	if err := migrate(ctx, databaseURL, quiet); err == nil || !strings.Contains(err.Error(), "another auditor is running") {
		t.Errorf("migrate while an auditor holds the lock: %v", err)
	}
	if err := migrate(ctx, "", quiet); err == nil {
		t.Error("migrate without a URL did not fail")
	}
}

func TestDoesNotStartWithoutTheTopic(t *testing.T) {
	w := newWorld(t)
	w.mirrorDown = true
	ctx, cancel := context.WithCancelCause(context.Background())
	defer cancel(nil)
	_, err := start(ctx, cancel, w.cfg, testRegistry, w.ledger, http.DefaultClient, quiet, fast)
	if err == nil || !strings.Contains(err.Error(), "could not be read") {
		t.Errorf("start with the Mirror Node down: %v", err)
	}
	// The failed start let go of the lock: the next one gets it.
	w.mirrorDown = false
	w.start()
}

func TestTheDatabaseIsBoundToItsTopicAndAccount(t *testing.T) {
	w := newWorld(t)
	w.start().stop()
	for name, edit := range map[string]func(*config.Config){
		"another topic":   func(c *config.Config) { c.ReceiptTopic = "0.0.11726414" },
		"another account": func(c *config.Config) { c.AccountID = "0.0.5006" },
		"another network": func(c *config.Config) { c.Network = "hedera:mainnet" },
	} {
		cfg := w.cfg
		edit(&cfg)
		ctx, cancel := context.WithCancelCause(context.Background())
		_, err := start(ctx, cancel, cfg, testRegistry, w.ledger, http.DefaultClient, quiet, fast)
		cancel(nil)
		if err == nil || !strings.Contains(err.Error(), "a database of its own") {
			t.Errorf("%s: start = %v", name, err)
		}
	}
	w.start()
}

// A key made for the tests; it holds nothing anywhere.
const (
	ensTestKey     = "4c0883a69102937d6231471b5dbb6204fe5129617082792ae468d01a3f362318"
	ensTestAddress = "0x2c7536E3605D9C16a7a3D7b1898e529396a65c23"
)

// ensRPC is a JSON-RPC server that knows its chain ID and nothing else.
func ensRPC(t *testing.T, chainID string) string {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var call struct {
			ID     json.RawMessage `json:"id"`
			Method string          `json:"method"`
		}
		json.NewDecoder(r.Body).Decode(&call)
		w.Header().Set("Content-Type", "application/json")
		if call.Method == "eth_chainId" {
			json.NewEncoder(w).Encode(map[string]any{"jsonrpc": "2.0", "id": call.ID, "result": chainID})
			return
		}
		json.NewEncoder(w).Encode(map[string]any{"jsonrpc": "2.0", "id": call.ID,
			"error": map[string]any{"code": -32000, "message": "not scripted"}})
	}))
	t.Cleanup(srv.Close)
	return srv.URL
}

func TestENSStartsOnSepoliaOnlyAndShowsItsAddress(t *testing.T) {
	w := newWorld(t)
	w.cfg.ENSPrivateKey = "0x" + ensTestKey
	w.cfg.ENSUniversalResolver = config.DefaultENSUniversalResolver
	var logs strings.Builder
	log := slog.New(slog.NewJSONHandler(&logs, nil))
	said := func() string { return strings.ToLower(logs.String()) }

	// Mainnet behind the URL: the auditor does not start.
	w.cfg.ENSRPCURL = ensRPC(t, "0x1")
	ctx, cancel := context.WithCancelCause(context.Background())
	_, err := start(ctx, cancel, w.cfg, testRegistry, w.ledger, http.DefaultClient, log, fast)
	cancel(nil)
	if err == nil || !strings.Contains(err.Error(), "AUDITOR_ENS_RPC_URL") || !strings.Contains(err.Error(), "not Ethereum Sepolia") ||
		!strings.Contains(err.Error(), "11155111") {
		t.Fatalf("start on chain 1 = %v", err)
	}
	if strings.Contains(strings.ToLower(err.Error()), ensTestKey[:16]) {
		t.Errorf("the error holds the key: %v", err)
	}

	// Sepolia: it starts, logs the address once and shows it in /healthz.
	w.cfg.ENSRPCURL = ensRPC(t, "0xaa36a7")
	ctx, cancel = context.WithCancelCause(context.Background())
	a, err := start(ctx, cancel, w.cfg, testRegistry, w.ledger, http.DefaultClient, log, fast)
	if err != nil {
		cancel(nil)
		t.Fatal(err)
	}
	srv := httptest.NewServer(a.handler)
	var health map[string]any
	resp, err := http.Get(srv.URL + "/healthz")
	if err != nil {
		t.Fatal(err)
	}
	json.NewDecoder(resp.Body).Decode(&health)
	resp.Body.Close()
	srv.Close()
	cancel(nil)
	a.wait(5 * time.Second)
	a.close()
	if health["ensAddress"] != ensTestAddress {
		t.Errorf("GET /healthz = %v, want ensAddress %s", health, ensTestAddress)
	}
	if n := strings.Count(logs.String(), `"msg":"ens delisting is on"`); n != 2 {
		t.Errorf("the address was logged %d times in two starts", n)
	}
	if !strings.Contains(logs.String(), ensTestAddress) {
		t.Error("the address is not in the log")
	}
	if strings.Contains(said(), ensTestKey[:16]) || strings.Contains(said(), ensTestKey[48:]) {
		t.Error("the log holds the key")
	}

	// A key that is not one stops the start, without being repeated.
	w.cfg.ENSPrivateKey = strings.Repeat("0", 64)
	ctx, cancel = context.WithCancelCause(context.Background())
	_, err = start(ctx, cancel, w.cfg, testRegistry, w.ledger, http.DefaultClient, log, fast)
	cancel(nil)
	if err == nil || !strings.Contains(err.Error(), "AUDITOR_ENS_PRIVATE_KEY") {
		t.Errorf("start with a zero key = %v", err)
	}

	// Without a key there is no ENS action and no address.
	w.cfg.ENSPrivateKey = ""
	r := w.start()
	health = nil
	r.get("/healthz", &health)
	if _, shown := health["ensAddress"]; shown {
		t.Errorf("GET /healthz without a key = %v", health)
	}
}

func TestHealthcheck(t *testing.T) {
	var status int
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/healthz" {
			t.Errorf("path = %q", r.URL.Path)
		}
		w.WriteHeader(status)
	}))
	defer srv.Close()
	_, port, _ := net.SplitHostPort(srv.Listener.Addr().String())

	status = http.StatusOK
	if err := healthcheck(srv.Listener.Addr().String()); err != nil {
		t.Errorf("healthy: %v", err)
	}
	// The container listens on every interface and is asked on the loopback.
	if err := healthcheck("0.0.0.0:" + port); err != nil {
		t.Errorf("0.0.0.0: %v", err)
	}
	if err := healthcheck(":" + port); err != nil {
		t.Errorf("no host: %v", err)
	}

	status = http.StatusServiceUnavailable
	if err := healthcheck(srv.Listener.Addr().String()); err == nil {
		t.Error("an error status passed")
	}
	if err := healthcheck("not an address"); err == nil {
		t.Error("a bad address passed")
	}
}
