package shared

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

const (
	testTopic = "0.0.4242"
	testPayer = "0.0.11700642"
)

type page struct {
	status int
	body   string
}

func entry(sequence int64, text string, overrides map[string]any) map[string]any {
	e := map[string]any{
		"chunk_info":          map[string]any{"number": 1, "total": 1},
		"consensus_timestamp": fmt.Sprintf("17963764%02d.088880104", sequence),
		"message":             base64.StdEncoding.EncodeToString([]byte(text)),
		"payer_account_id":    testPayer,
		"running_hash":        "aGFzaA==",
		"sequence_number":     sequence,
		"topic_id":            testTopic,
	}
	for key, value := range overrides {
		if value == nil {
			delete(e, key)
		} else {
			e[key] = value
		}
	}
	return e
}

func pageBody(t *testing.T, next any, entries ...map[string]any) string {
	t.Helper()
	if entries == nil {
		entries = []map[string]any{}
	}
	raw, err := json.Marshal(map[string]any{"messages": entries, "links": map[string]any{"next": next}})
	if err != nil {
		t.Fatal(err)
	}
	return string(raw)
}

func firstPath(from int64) string {
	return fmt.Sprintf("/api/v1/topics/%s/messages?sequencenumber=gte:%d&order=asc&limit=100", testTopic, from)
}

func serve(t *testing.T, pages map[string]page) (string, *[]string) {
	t.Helper()
	var calls []string
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls = append(calls, r.URL.RequestURI())
		p, ok := pages[r.URL.RequestURI()]
		if !ok {
			http.NotFound(w, r)
			return
		}
		if p.status != 0 {
			w.WriteHeader(p.status)
		}
		_, _ = w.Write([]byte(p.body))
	}))
	t.Cleanup(server.Close)
	return server.URL, &calls
}

func validCanonical(t *testing.T) []string {
	t.Helper()
	var out []string
	for _, f := range loadFixtures(t) {
		if f.expected != "ok" {
			continue
		}
		canonical, err := Canonicalize(f.value)
		if err != nil {
			t.Fatal(err)
		}
		out = append(out, canonical)
	}
	return out
}

func read(t *testing.T, base string, from int64) (TopicRead, error) {
	t.Helper()
	return ReadTopic(context.Background(), ReadOptions{TopicID: testTopic, FromSequence: from, MirrorNodeURL: base})
}

func TestReadTopicReturnsTypedMessages(t *testing.T) {
	valid := validCanonical(t)
	base, _ := serve(t, map[string]page{firstPath(1): {body: pageBody(t, nil, entry(1, valid[0], nil))}})
	result, err := read(t, base, 1)
	if err != nil {
		t.Fatal(err)
	}
	if len(result.Messages) != 1 || len(result.Rejected) != 0 || result.NextSequence != 2 {
		t.Fatalf("unexpected result %+v", result)
	}
	got := result.Messages[0]
	if got.SequenceNumber != 1 || got.ConsensusTimestamp != "1796376401.088880104" || got.Payer != testPayer {
		t.Fatalf("unexpected metadata %+v", got)
	}
	encoded, err := EncodeMessage(got.Message)
	if err != nil || string(encoded) != valid[0] {
		t.Fatalf("message differs: %s, %v", encoded, err)
	}
}

func TestReadTopicFollowsNextLinks(t *testing.T) {
	valid := validCanonical(t)
	next := fmt.Sprintf("/api/v1/topics/%s/messages?order=asc&limit=100&sequencenumber=gt:2", testTopic)
	base, calls := serve(t, map[string]page{
		firstPath(1): {body: pageBody(t, next, entry(1, valid[0], nil), entry(2, valid[1], nil))},
		next:         {body: pageBody(t, nil, entry(3, valid[2], nil))},
	})
	result, err := read(t, base, 1)
	if err != nil {
		t.Fatal(err)
	}
	if len(result.Messages) != 3 || result.NextSequence != 4 || len(*calls) != 2 {
		t.Fatalf("unexpected result %+v after calls %v", result, *calls)
	}
}

func TestReadTopicFromSequenceOnEmptyTail(t *testing.T) {
	base, _ := serve(t, map[string]page{firstPath(7): {body: pageBody(t, nil)}})
	result, err := read(t, base, 7)
	if err != nil || len(result.Messages) != 0 || len(result.Rejected) != 0 || result.NextSequence != 7 {
		t.Fatalf("unexpected %+v, %v", result, err)
	}
}

func TestReadTopicRejectsJunkWithoutFailing(t *testing.T) {
	valid := validCanonical(t)
	var pretty map[string]any
	_ = json.Unmarshal([]byte(valid[0]), &pretty)
	prettyText, _ := json.MarshalIndent(pretty, "", " ")
	base, _ := serve(t, map[string]page{firstPath(1): {body: pageBody(t, nil,
		entry(1, "hello", nil),
		entry(2, `{"v":1,"type":"grant.request.v9"}`, nil),
		entry(3, string(prettyText), nil),
		entry(4, valid[1], nil),
	)}})
	result, err := read(t, base, 1)
	if err != nil {
		t.Fatal(err)
	}
	want := []ReasonCode{InvalidJSON, UnknownType, NotCanonical}
	if len(result.Rejected) != len(want) {
		t.Fatalf("unexpected rejected %+v", result.Rejected)
	}
	for i, r := range result.Rejected {
		if r.Reason != want[i] || r.SequenceNumber != int64(i+1) || r.Payer != testPayer {
			t.Errorf("rejected[%d] = %+v", i, r)
		}
	}
	if len(result.Messages) != 1 || result.Messages[0].SequenceNumber != 4 {
		t.Fatalf("unexpected messages %+v", result.Messages)
	}
}

func TestReadTopicFailsLoudly(t *testing.T) {
	cases := map[string]page{
		"an HTTP error":               {status: 500, body: `{"_status":{"messages":[]}}`},
		"a body that is not JSON":     {body: "<html>"},
		"no messages array":           {body: `{"links":{"next":null}}`},
		"no links":                    {body: `{"messages":[]}`},
		"links without next":          {body: `{"messages":[],"links":{}}`},
		"missing payer":               {body: pageBody(t, nil, entry(1, "{}", map[string]any{"payer_account_id": nil}))},
		"malformed timestamp":         {body: pageBody(t, nil, entry(1, "{}", map[string]any{"consensus_timestamp": "yesterday"}))},
		"invalid base64":              {body: pageBody(t, nil, entry(1, "{}", map[string]any{"message": "!!!"}))},
		"another topic":               {body: pageBody(t, nil, entry(1, "{}", map[string]any{"topic_id": "0.0.1"}))},
		"a gap in sequence numbers":   {body: pageBody(t, nil, entry(1, "{}", nil), entry(3, "{}", nil))},
		"a late first message":        {body: pageBody(t, nil, entry(2, "{}", nil))},
		"a fractional sequence":       {body: strings.Replace(pageBody(t, nil, entry(1, "{}", nil)), `"sequence_number":1`, `"sequence_number":1.5`, 1)},
		"a next link to another host": {body: pageBody(t, "https://evil.test/api/v1/topics/0.0.4242/messages", entry(1, "{}", nil))},
	}
	for name, p := range cases {
		t.Run(name, func(t *testing.T) {
			base, _ := serve(t, map[string]page{firstPath(1): p})
			_, err := read(t, base, 1)
			var mirrorError *MirrorNodeError
			if !errors.As(err, &mirrorError) {
				t.Fatalf("expected MirrorNodeError, got %v", err)
			}
		})
	}
}

func TestReadTopicFailsOnNetworkError(t *testing.T) {
	_, err := read(t, "http://127.0.0.1:1", 1)
	var mirrorError *MirrorNodeError
	if !errors.As(err, &mirrorError) {
		t.Fatalf("expected MirrorNodeError, got %v", err)
	}
}

func TestReadTopicRefusesBadOptions(t *testing.T) {
	bad := []ReadOptions{
		{TopicID: testTopic, FromSequence: 0},
		{TopicID: "0.0.1/../x", FromSequence: 1},
		{TopicID: testTopic, FromSequence: 1, PageSize: 101},
	}
	for _, options := range bad {
		if _, err := ReadTopic(context.Background(), options); err == nil {
			t.Errorf("accepted %+v", options)
		}
	}
}

func TestReadTopicTimesOutEachRequest(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		<-r.Context().Done()
	}))
	defer server.Close()
	_, err := ReadTopic(context.Background(), ReadOptions{
		TopicID: testTopic, FromSequence: 1, MirrorNodeURL: server.URL, Timeout: 20 * time.Millisecond,
	})
	var mirrorErr *MirrorNodeError
	if !errors.As(err, &mirrorErr) || !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("expected a MirrorNodeError from the deadline, got %v", err)
	}
	if !strings.Contains(err.Error(), "timed out after 20ms") {
		t.Fatalf("error does not name the timeout: %v", err)
	}
}

func TestReadOptionsTimeoutDefaultsToTenSeconds(t *testing.T) {
	if DefaultMirrorNodeTimeout != 10*time.Second {
		t.Fatalf("DefaultMirrorNodeTimeout is %v", DefaultMirrorNodeTimeout)
	}
	options, err := ReadOptions{TopicID: testTopic, FromSequence: 1}.withDefaults()
	if err != nil {
		t.Fatal(err)
	}
	if options.Timeout != DefaultMirrorNodeTimeout {
		t.Fatalf("default timeout is %v", options.Timeout)
	}
	if _, err := (ReadOptions{TopicID: testTopic, FromSequence: 1, Timeout: -time.Second}).withDefaults(); err == nil {
		t.Fatal("a negative timeout was accepted")
	}
}
