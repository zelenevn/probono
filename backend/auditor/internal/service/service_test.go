package service

import (
	"fmt"
	"io"
	"log/slog"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/zelenevn/probono/backend/auditor/internal/audit"
	"github.com/zelenevn/probono/backend/auditor/internal/delist"
	"github.com/zelenevn/probono/backend/auditor/internal/fake"
	"github.com/zelenevn/probono/backend/auditor/internal/outbox"
	"github.com/zelenevn/probono/backend/auditor/internal/registry"
	"github.com/zelenevn/probono/backend/auditor/rating"
	"github.com/zelenevn/probono/packages/shared"
)

const (
	alpha = "alpha.providers.probono.eth"
	beta  = "beta.providers.probono.eth"
	other = "0.0.6666"
)

var quiet = slog.New(slog.NewTextHandler(io.Discard, nil))

func tx(n int) string { return fmt.Sprintf("0.0.9001-1796402000-%09d", n) }

func result(provider, verdict string, n int) shared.AuditResult {
	return shared.AuditResult{V: 1, Type: "audit.result", TxID: tx(n), Provider: provider, Verdict: verdict, Method: Method}
}

// topic numbers the messages as the Mirror Node would.
type topic []shared.TopicMessage

func (t *topic) post(payer string, message shared.Message) {
	*t = append(*t, shared.TopicMessage{SequenceNumber: int64(len(*t) + 1), Payer: payer, Message: message})
}

// rebuild opens the outbox in dir and builds the service from the topic. No
// worker runs: the outbox posts nothing.
func rebuild(t *testing.T, dir string, messages topic) (*Service, *outbox.Outbox) {
	t.Helper()
	box, err := outbox.Open(filepath.Join(dir, "outbox"), fake.NewLedger(), quiet)
	if err != nil {
		t.Fatal(err)
	}
	audits, err := audit.Open(filepath.Join(dir, "audits"))
	if err != nil {
		t.Fatal(err)
	}
	s, err := New(Options{
		Account: fake.Auditor, Topic: fake.Topic,
		Registry: &registry.Registry{
			Models:    map[string]registry.Model{},
			Providers: map[string]registry.Provider{alpha: {Account: "0.0.2001"}, beta: {Account: "0.0.2002"}},
		},
		Outbox: box, Audits: audits, Log: quiet,
		Delisting: delist.NewRunner(nil, quiet, time.Millisecond, time.Millisecond),
	}, messages)
	if err != nil {
		t.Fatal(err)
	}
	return s, box
}

func standing(s *Service, provider string) rating.Standing {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.table.Get(provider)
}

func queue(t *testing.T, box *outbox.Outbox, key string, message shared.Message) {
	t.Helper()
	raw, err := shared.EncodeMessage(message)
	if err != nil {
		t.Fatal(err)
	}
	if _, added, err := box.Add(key, raw); err != nil || !added {
		t.Fatalf("Add(%s) = %v, %v", key, added, err)
	}
}

func pendingKeys(box *outbox.Outbox) []string {
	var keys []string
	for _, e := range box.Entries() {
		if !e.Posted {
			keys = append(keys, e.Key)
		}
	}
	return keys
}

func TestRebuildCountsOnlyTheAuditorsFirstResultPerPayment(t *testing.T) {
	var messages topic
	// Anyone can post: a stranger's verdicts and delisting count for nothing.
	messages.post(other, result(alpha, "fail", 1))
	messages.post(other, result(alpha, "fail", 2))
	messages.post(other, result(alpha, "fail", 3))
	messages.post(other, shared.ProviderDelisted{V: 1, Type: "provider.delisted", Provider: beta, Reason: "says a stranger"})
	messages.post(fake.Auditor, result(alpha, "fail", 4))
	// A second result for the same payment, even with another verdict.
	messages.post(fake.Auditor, result(alpha, "fail", 4))
	messages.post(fake.Auditor, result(alpha, "pass", 4))
	messages.post(fake.Auditor, result(alpha, "pass", 5))
	// Other message types share the log.
	messages.post(fake.Auditor, shared.GrantResult{V: 1, Type: "grant.result", GrantID: "grant-1", ResultURI: "https://example.org", ResultHash: strings.Repeat("a", 64)})

	s, box := rebuild(t, t.TempDir(), messages)
	if got := standing(s, alpha); got != (rating.Standing{Score: 41, Passes: 1, Fails: 1}) {
		t.Errorf("alpha = %+v", got)
	}
	if got := standing(s, beta); got != (rating.Standing{Score: 60}) {
		t.Errorf("beta = %+v", got)
	}
	if box.Pending() != 0 {
		t.Errorf("the rebuild queued %v", pendingKeys(box))
	}
}

func TestRebuildAppliesResultsInTopicOrder(t *testing.T) {
	to100 := func() topic {
		var messages topic
		for n := 1; n <= 40; n++ {
			messages.post(fake.Auditor, result(alpha, "pass", n))
		}
		return messages
	}
	passFail := to100()
	passFail.post(fake.Auditor, result(alpha, "pass", 41))
	passFail.post(fake.Auditor, result(alpha, "fail", 42))
	failPass := to100()
	failPass.post(fake.Auditor, result(alpha, "fail", 42))
	failPass.post(fake.Auditor, result(alpha, "pass", 41))

	s, _ := rebuild(t, t.TempDir(), passFail)
	if got := standing(s, alpha).Score; got != 80 {
		t.Errorf("from 100, pass then fail = %d, want 80", got)
	}
	s, _ = rebuild(t, t.TempDir(), failPass)
	if got := standing(s, alpha).Score; got != 81 {
		t.Errorf("from 100, fail then pass = %d, want 81", got)
	}
}

func TestRebuildAddsTheOutboxAfterTheTopic(t *testing.T) {
	dir := t.TempDir()
	_, box := rebuild(t, dir, nil)
	// Queued before the restart: one result the topic already shows (it was
	// posted, the record of that was lost), and two it does not.
	queue(t, box, resultKey(tx(1)), result(alpha, "fail", 1))
	queue(t, box, resultKey(tx(2)), result(alpha, "pass", 2))
	queue(t, box, resultKey(tx(3)), result(beta, "pass", 3))

	var messages topic
	messages.post(fake.Auditor, result(alpha, "fail", 1))
	s, box := rebuild(t, dir, messages)
	if got := standing(s, alpha); got != (rating.Standing{Score: 41, Passes: 1, Fails: 1}) {
		t.Errorf("alpha = %+v", got)
	}
	if got := standing(s, beta); got != (rating.Standing{Score: 61, Passes: 1}) {
		t.Errorf("beta = %+v", got)
	}
	// The one on the topic is not posted a second time.
	if got := pendingKeys(box); !slices.Equal(got, []string{resultKey(tx(2)), resultKey(tx(3))}) {
		t.Errorf("pending = %v", got)
	}
	if e, _ := box.Get(resultKey(tx(1))); !e.Posted {
		t.Error("the result the topic shows is still queued")
	}
}

func TestRebuildQueuesAMissingDelistingOnce(t *testing.T) {
	// The auditor stopped between the second fail and its provider.delisted.
	var messages topic
	messages.post(fake.Auditor, result(alpha, "fail", 1))
	messages.post(fake.Auditor, result(alpha, "fail", 2))
	dir := t.TempDir()
	s, box := rebuild(t, dir, messages)
	want := rating.Standing{Score: 20, Fails: 2, Delisted: true, Reason: "score 20 after failed audit " + tx(2)}
	if got := standing(s, alpha); got != want {
		t.Errorf("alpha = %+v", got)
	}
	if got := pendingKeys(box); !slices.Equal(got, []string{delistedKey(alpha)}) {
		t.Fatalf("pending = %v", got)
	}
	e, _ := box.Get(delistedKey(alpha))
	wantMessage := `{"provider":"` + alpha + `","reason":"` + want.Reason + `","type":"provider.delisted","v":1}`
	if string(e.Message) != wantMessage {
		t.Errorf("queued %s\nwant   %s", e.Message, wantMessage)
	}

	// Again, before it is posted and after: still one.
	s, box = rebuild(t, dir, messages)
	if got := box.Entries(); len(got) != 1 || standing(s, alpha) != want {
		t.Errorf("after a second start: %d messages, %+v", len(got), standing(s, alpha))
	}
	messages.post(fake.Auditor, shared.ProviderDelisted{V: 1, Type: "provider.delisted", Provider: alpha, Reason: want.Reason})
	s, box = rebuild(t, dir, messages)
	if box.Pending() != 0 || standing(s, alpha) != want {
		t.Errorf("after it is on the topic: pending %v, %+v", pendingKeys(box), standing(s, alpha))
	}
	// And with a fresh data directory the topic alone says it all.
	s, box = rebuild(t, t.TempDir(), messages)
	if box.Pending() != 0 || standing(s, alpha) != want {
		t.Errorf("from the topic alone: pending %v, %+v", pendingKeys(box), standing(s, alpha))
	}
}

func TestRebuildRefusesABrokenOutbox(t *testing.T) {
	dir := t.TempDir()
	_, box := rebuild(t, dir, nil)
	if _, _, err := box.Add("audit.result:x", []byte(`{"not":"a message"}`)); err != nil {
		t.Fatal(err)
	}
	audits, _ := audit.Open(filepath.Join(dir, "audits"))
	_, err := New(Options{Account: fake.Auditor, Topic: fake.Topic, Registry: &registry.Registry{}, Outbox: box, Audits: audits,
		Log: quiet, Delisting: delist.NewRunner(nil, quiet, time.Millisecond, time.Millisecond)}, nil)
	if err == nil {
		t.Error("an outbox with a message that is not valid was taken")
	}
}

func TestNormalizeTxID(t *testing.T) {
	tests := map[string]string{
		"0.0.7162784-1796402565-237310203":    "0.0.7162784-1796402565-237310203",
		"0.0.7162784-0001796402565-237310203": "0.0.7162784-1796402565-237310203",
		"0.0.5-0123-000000001":                "0.0.5-123-000000001",
		"0.0.5-0-000000000":                   "0.0.5-0-000000000",
		"0.0.5-000-000000000":                 "0.0.5-0-000000000",
		"0.0.7162784@1796402565.237310203":    "",
		"0.0.5-123-1":                         "",
		"0.0.05-123-000000001":                "",
		"0.0.5-123-000000001 ":                "",
		"":                                    "",
	}
	for in, want := range tests {
		got, ok := NormalizeTxID(in)
		if got != want || ok != (want != "") {
			t.Errorf("NormalizeTxID(%q) = %q, %v; want %q", in, got, ok, want)
		}
	}
}
