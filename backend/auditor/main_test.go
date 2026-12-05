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
	"github.com/zelenevn/probono/backend/auditor/internal/registry"
	"github.com/zelenevn/probono/backend/auditor/internal/service"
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

// world is everything around the auditor: the ledger with its Mirror Node,
// the indexer, the reference server and the files. It outlives a restart.
type world struct {
	t          *testing.T
	ledger     *fake.Ledger
	indexer    *fake.Indexer
	ref        *fake.Reference
	mirrorDown bool
	cfg        config.Config
}

func newWorld(t *testing.T) *world {
	w := &world{t: t, ledger: fake.NewLedger(), indexer: fake.NewIndexer(t), ref: fake.NewReference(t)}
	// The honest provider served the reference model; the cheat served
	// something that answers differently.
	w.ref.Script(func(_ int, request fake.ChatRequest) (int, string) {
		return 200, fake.Content(answer)
	})
	dir := t.TempDir()
	names := filepath.Join(dir, "names.json")
	if err := os.WriteFile(names, []byte(namesFile), 0o600); err != nil {
		t.Fatal(err)
	}
	w.cfg = config.Config{
		IndexerURL: w.indexer.URL, ReferenceURL: w.ref.URL, ReferenceTimeout: 5 * time.Second,
		Network: "hedera:testnet", AccountID: fake.Auditor, ReceiptTopic: fake.Topic,
		MirrorURL: w.ledger.Mirror(t, &w.mirrorDown), DataDir: filepath.Join(dir, "data"), NamesFile: names,
	}
	return w
}

var testRegistry = &registry.Registry{
	Models:    map[string]registry.Model{fake.ModelHash: {Name: fake.Model, Reference: fake.ReferenceModel}},
	Providers: map[string]registry.Provider{honest: {Account: honestAccount}, cheat: {Account: cheatAccount}},
}

// running is one run of the auditor.
type running struct {
	w    *world
	app  *app
	api  string
	stop func()
}

func (w *world) start() *running {
	w.t.Helper()
	ctx, cancel := context.WithCancel(context.Background())
	log := slog.New(slog.NewTextHandler(io.Discard, nil))
	a, err := start(ctx, w.cfg, testRegistry, w.ledger, http.DefaultClient, log)
	if err != nil {
		cancel()
		w.t.Fatal(err)
	}
	srv := httptest.NewServer(a.handler)
	stopped := false
	r := &running{w: w, app: a, api: srv.URL}
	r.stop = func() {
		if stopped {
			return
		}
		stopped = true
		srv.Close()
		cancel()
		a.wait(5 * time.Second)
	}
	w.t.Cleanup(r.stop)
	return r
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

func (r *running) report(c fake.Call) {
	r.w.t.Helper()
	resp, err := http.Post(r.api+"/audits", "application/json", strings.NewReader(c.Body(r.w.t)))
	if err != nil {
		r.w.t.Fatal(err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusAccepted {
		body, _ := io.ReadAll(resp.Body)
		r.w.t.Fatalf("POST /audits for %s = %d %s", c.TxID, resp.StatusCode, body)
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
		return a.Verdict != nil && (!posted || *a.Message == service.MessagePosted)
	})
	if a := r.audit(c.TxID); *a.Verdict != verdict {
		r.w.t.Errorf("%s: verdict %s, want %s", c.TxID, *a.Verdict, verdict)
	}
}

// scores is /providers without what a restart may change: where a message
// is and how far the actions are.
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

func (w *world) cheatAnswers() {
	w.ref.Script(func(_ int, request fake.ChatRequest) (int, string) {
		if seed, _ := request.Body["seed"].(float64); seed >= 1000+cheatCalls {
			return 200, fake.Content("The capital of France is Paris, a city on the Seine.")
		}
		return 200, fake.Content(answer)
	})
}

func TestHonestProviderKeepsItsScoreAndACheatIsDelisted(t *testing.T) {
	w := newWorld(t)
	w.cheatAnswers()
	r := w.start()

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

	// The cheat gets no further audits; the honest provider is untouched.
	third := w.served(cheatCalls+3, cheat, cheatAccount, "Paris.")
	resp, err := http.Post(r.api+"/audits", "application/json", strings.NewReader(third.Body(t)))
	if err != nil {
		t.Fatal(err)
	}
	resp.Body.Close()
	if resp.StatusCode != http.StatusUnprocessableEntity {
		t.Errorf("POST /audits for the delisted cheat = %d", resp.StatusCode)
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
	fake.Eventually(t, "the delisting action after the restart", func() bool {
		d := r.providers()[cheat].Delisting
		return d != nil && len(d.Actions) == 1 && d.Actions[0].State == "done"
	})
	time.Sleep(50 * time.Millisecond)
	if got := w.types(); !slices.Equal(got, want) {
		t.Errorf("after a restart the topic holds %v", got)
	}
}

func TestRestartBetweenAVerdictAndItsPosting(t *testing.T) {
	w := newWorld(t)
	w.cheatAnswers()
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
	fake.Eventually(t, "the delisting", func() bool { return r.providers()[cheat].Delisting != nil })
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

	// Stop with six messages unposted, then start on a healed network.
	r.stop()
	// As if it had stopped right after queuing the cheat's first result,
	// before the audit's record said so: the audit is still "queued" on disk.
	record := filepath.Join(w.cfg.DataDir, "audits", calls[1].call.TxID+".json")
	raw, err := os.ReadFile(record)
	if err != nil {
		t.Fatal(err)
	}
	undone := strings.Replace(strings.Replace(string(raw), `"state":"done"`, `"state":"queued"`, 1), `"verdict":"fail"`, `"verdict":""`, 1)
	if undone == string(raw) {
		t.Fatalf("the audit record changed shape: %s", raw)
	}
	if err := os.WriteFile(record, []byte(undone), 0o600); err != nil {
		t.Fatal(err)
	}
	w.ledger.Fail(nil)
	r = w.start()
	if got := r.scores(); !slices.Equal(got, before) {
		t.Errorf("scores after the restart = %+v\nbefore             %+v", got, before)
	}
	for _, c := range calls {
		r.decided(c.call, c.verdict, true)
	}
	fake.Eventually(t, "the provider.delisted", func() bool { return len(w.ledger.By(fake.Auditor)) == 6 })

	// Each message once, in the order the verdicts were reached.
	posted := w.ledger.By(fake.Auditor)
	for i, c := range calls {
		wantMessage := `{"method":"rerun-seed-match","provider":"` + c.call.Receipt.Provider + `","txId":"` + c.call.TxID +
			`","type":"audit.result","v":1,"verdict":"` + c.verdict + `"}`
		// The provider.delisted follows the fail that caused it.
		at := i
		if i == 4 {
			at = 5
		}
		if posted[at] != wantMessage {
			t.Errorf("message %d = %s\nwant %s", at, posted[at], wantMessage)
		}
	}
	if !strings.Contains(posted[4], `"type":"provider.delisted"`) || !strings.Contains(posted[4], cheat) {
		t.Errorf("message 4 = %s", posted[4])
	}
	if n := len(w.ref.Requests()); n != 3+2*2 {
		t.Errorf("%d reference runs: an audit was run again after the restart", n)
	}

	// Once more, now from the topic alone, and then with the data gone.
	r.stop()
	r = w.start()
	if got := r.scores(); !slices.Equal(got, before) {
		t.Errorf("scores after a second restart = %+v", got)
	}
	r.stop()
	if err := os.RemoveAll(w.cfg.DataDir); err != nil {
		t.Fatal(err)
	}
	r = w.start()
	if got := r.scores(); !slices.Equal(got, before) {
		t.Errorf("scores rebuilt from the topic alone = %+v", got)
	}
	time.Sleep(50 * time.Millisecond)
	if got := w.ledger.By(fake.Auditor); len(got) != 6 {
		t.Errorf("the topic holds %d messages of the auditor, want 6", len(got))
	}
	if w.nameStatus(cheat) != "delisted" || w.nameStatus(honest) != "active" {
		t.Errorf("names file: cheat %q, honest %q", w.nameStatus(cheat), w.nameStatus(honest))
	}
}

func TestDoesNotStartWithoutTheTopic(t *testing.T) {
	w := newWorld(t)
	w.mirrorDown = true
	log := slog.New(slog.NewTextHandler(io.Discard, nil))
	_, err := start(context.Background(), w.cfg, testRegistry, w.ledger, http.DefaultClient, log)
	if err == nil || !strings.Contains(err.Error(), "could not be read") {
		t.Errorf("start with the Mirror Node down: %v", err)
	}
}

func TestDataDirIsBoundToItsTopicAndAccount(t *testing.T) {
	w := newWorld(t)
	w.start().stop()
	log := slog.New(slog.NewTextHandler(io.Discard, nil))
	for name, edit := range map[string]func(*config.Config){
		"another topic":   func(c *config.Config) { c.ReceiptTopic = "0.0.11726414" },
		"another account": func(c *config.Config) { c.AccountID = "0.0.5006" },
		"another network": func(c *config.Config) { c.Network = "hedera:mainnet" },
	} {
		cfg := w.cfg
		edit(&cfg)
		if _, err := start(context.Background(), cfg, testRegistry, w.ledger, http.DefaultClient, log); err == nil || !strings.Contains(err.Error(), "belongs to") {
			t.Errorf("%s: start = %v", name, err)
		}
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
