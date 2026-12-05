package hcs

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"log/slog"
	"net/http"
	"os"
	"strings"
	"sync"
	"testing"
	"time"

	hiero "github.com/hiero-ledger/hiero-sdk-go/v2/sdk"

	"github.com/zelenevn/probono/backend/provider-gateway/internal/receipt"
)

// TestNetworkReceipts posts receipts to a scratch topic on testnet. It runs
// only when HCS_TEST_ACCOUNT and HCS_TEST_KEY name a funded testnet account,
// and costs that account a few cents of test HBAR:
//
//	HCS_TEST_ACCOUNT=0.0.x HCS_TEST_KEY=... go test -run TestNetworkReceipts -v ./internal/hcs
//
// HCS_TEST_TOPIC reuses a topic instead of creating one.
func TestNetworkReceipts(t *testing.T) {
	account, key := os.Getenv("HCS_TEST_ACCOUNT"), os.Getenv("HCS_TEST_KEY")
	if account == "" || key == "" {
		t.Skip("HCS_TEST_ACCOUNT and HCS_TEST_KEY are not set")
	}
	const mirrorURL = "https://testnet.mirrornode.hedera.com"
	ctx := context.Background()
	opt := Options{Network: "hedera:testnet", Account: account, Key: key, Topic: "0.0.1", MirrorURL: mirrorURL}

	topic := os.Getenv("HCS_TEST_TOPIC")
	if topic == "" {
		// Any topic ID will do for the client that creates the real one.
		setup, err := New(ctx, opt)
		if err != nil {
			t.Fatal(err)
		}
		resp, err := hiero.NewTopicCreateTransaction().SetTopicMemo("probono:provider-gateway:test").Execute(setup.sdk)
		if err != nil {
			t.Fatal(err)
		}
		created, err := resp.SetValidateStatus(true).GetReceipt(setup.sdk)
		if err != nil || created.TopicID == nil {
			t.Fatalf("topic create: %v", err)
		}
		topic = created.TopicID.String()
		setup.Close()
	}
	t.Logf("topic %s: https://hashscan.io/testnet/topic/%s", topic, topic)

	opt.Topic = topic
	c, err := New(ctx, opt)
	if err != nil {
		t.Fatal(err)
	}
	defer c.Close()

	build := func(nanos int, answer string) (string, []byte) {
		r, err := receipt.Build("node-test.probono.eth", receipt.Call{
			Transaction: fmt.Sprintf("%s@%d.%d", account, time.Now().Unix(), nanos),
			Model:       "test-model",
			Amount:      "1000000",
			Request:     []byte(`{"model":"test-model","seed":7}`),
			Answer:      []byte(answer),
		})
		if err != nil {
			t.Fatal(err)
		}
		message, err := r.Encode()
		if err != nil {
			t.Fatal(err)
		}
		return r.TxID, message
	}

	// 1. The network takes one transaction ID once: the claim every retry in
	// the outbox rests on.
	_, direct := build(1, `{"choices":[{"message":{"content":"direct"}}]}`)
	attempt, _ := c.NewAttempt()
	sequence, err := c.Submit(ctx, attempt, direct)
	if err != nil {
		t.Fatalf("first submit: %v", err)
	}
	t.Logf("posted as sequence %d under %s", sequence, attempt)
	if _, err := c.Submit(ctx, attempt, direct); err == nil {
		t.Error("the same transaction ID was accepted twice")
	} else {
		t.Logf("second submit of the same ID: %v", err)
	}

	// 2. A receipt through the outbox, as the gateway posts it.
	q := &oneQueue{}
	box := receipt.New(q, c, slog.New(slog.NewTextHandler(os.Stderr, nil)))
	runCtx, stop := context.WithCancel(ctx)
	defer stop()
	go box.Run(runCtx)
	payment, queued := build(2, `{"choices":[{"message":{"content":"through the outbox"}}],"usage":{"prompt_tokens":3,"completion_tokens":4}}`)
	started := time.Now()
	if err := box.Add(payment, queued); err != nil {
		t.Fatal(err)
	}
	for !q.done() {
		if time.Since(started) > time.Minute {
			t.Fatal("the outbox did not post the receipt within a minute")
		}
		time.Sleep(100 * time.Millisecond)
	}
	t.Logf("the outbox posted its receipt in %s", time.Since(started).Round(100*time.Millisecond))

	// 3. What a reader sees: each message once, byte for byte, written by the account.
	deadline := time.Now().Add(30 * time.Second)
	for {
		state, err := c.Lookup(ctx, attempt)
		if err == nil && state == receipt.Posted {
			break
		}
		if time.Now().After(deadline) {
			t.Fatalf("Lookup = %v, %v; want posted", state, err)
		}
		time.Sleep(time.Second)
	}
	var seen map[string]int
	for {
		seen = map[string]int{}
		var page struct {
			Messages []struct {
				Message string `json:"message"`
				Payer   string `json:"payer_account_id"`
			} `json:"messages"`
		}
		resp, err := http.Get(mirrorURL + "/api/v1/topics/" + topic + "/messages?order=desc&limit=10")
		if err != nil {
			t.Fatal(err)
		}
		err = json.NewDecoder(resp.Body).Decode(&page)
		resp.Body.Close()
		if err != nil {
			t.Fatal(err)
		}
		for _, m := range page.Messages {
			raw, _ := base64.StdEncoding.DecodeString(m.Message)
			seen[string(raw)]++
			if m.Payer != account {
				t.Errorf("message written by %s, want %s", m.Payer, account)
			}
		}
		if (seen[string(direct)] > 0 && seen[string(queued)] > 0) || time.Now().After(deadline) {
			break
		}
		time.Sleep(time.Second)
	}
	for name, message := range map[string][]byte{"direct": direct, "outbox": queued} {
		if seen[string(message)] != 1 {
			t.Errorf("%s receipt is on the topic %d times, want once", name, seen[string(message)])
		}
		if !strings.HasPrefix(string(message), `{"amount":"1000000","model":"test-model"`) || len(message) > receipt.MaxMessageBytes {
			t.Errorf("%s receipt = %s", name, message)
		}
	}
	t.Logf("a receipt is %d bytes: %s", len(queued), queued)
}

type oneQueue struct {
	mu     sync.Mutex
	entry  *receipt.Entry
	next   time.Time
	posted bool
}

func (q *oneQueue) Prepare(context.Context) error { return nil }

func (q *oneQueue) Import(context.Context) error { return nil }

func (q *oneQueue) Add(_ context.Context, payment string, message []byte) error {
	q.mu.Lock()
	defer q.mu.Unlock()
	if q.entry == nil {
		q.entry, q.next = &receipt.Entry{Payment: payment, Message: message}, time.Now()
	}
	return nil
}

func (q *oneQueue) Claim(_ context.Context, _ time.Duration) (*receipt.Entry, error) {
	q.mu.Lock()
	defer q.mu.Unlock()
	if q.entry == nil || q.posted || time.Now().Before(q.next) || q.entry.Lease != "" {
		return nil, nil
	}
	q.entry.Lease = "lease"
	e := *q.entry
	return &e, nil
}

func (q *oneQueue) SaveAttempt(_ context.Context, e *receipt.Entry) error {
	q.mu.Lock()
	defer q.mu.Unlock()
	q.entry.Attempt, q.entry.ValidStart = e.Attempt, e.ValidStart
	return nil
}

func (q *oneQueue) Release(_ context.Context, e *receipt.Entry, wait time.Duration) error {
	q.mu.Lock()
	defer q.mu.Unlock()
	q.entry.Failures, q.entry.Lease, q.next = e.Failures, "", time.Now().Add(wait)
	return nil
}

func (q *oneQueue) Posted(context.Context, *receipt.Entry, uint64) error {
	q.mu.Lock()
	defer q.mu.Unlock()
	q.posted = true
	return nil
}

func (q *oneQueue) done() bool {
	q.mu.Lock()
	defer q.mu.Unlock()
	return q.posted
}
