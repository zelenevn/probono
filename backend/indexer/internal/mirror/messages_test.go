package mirror

import (
	"context"
	"encoding/base64"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strconv"
	"strings"
	"testing"
	"time"
)

const (
	testTopic = "0.0.11730527"
	testPayee = "0.0.11716993"
	// messagesNext is the next link the Mirror Node gives after a full page.
	messagesNext = `"/api/v1/topics/0.0.11730527/messages?sequencenumber=gt:3&order=asc&limit=2&timestamp=gt:1796402580.373057825"`
)

// message renders one topic message entry. chunk is a raw JSON value.
func message(seq int, consensus, payer, payload, chunk string) string {
	return `{"chunk_info":` + chunk + `,"consensus_timestamp":"` + consensus + `","message":"` +
		base64.StdEncoding.EncodeToString([]byte(payload)) + `","payer_account_id":"` + payer +
		`","running_hash":"AAAA","running_hash_version":3,"sequence_number":` + strconv.Itoa(seq) +
		`,"topic_id":"` + testTopic + `"}`
}

const oneChunk = `{"initial_transaction_id":{"account_id":"0.0.11716993","nonce":0,"scheduled":false,"transaction_valid_start":"1796402579.000000000"},"number":1,"total":1}`

// messages renders a response; next is a raw JSON value, a quoted link or null.
func messages(next string, entries ...string) string {
	return `{"messages":[` + strings.Join(entries, ",") + `],"links":{"next":` + next + `}}`
}

// serveMessages answers every request with body and records the last path and
// query.
func serveMessages(t *testing.T, status int, body string) (*Client, *string, *url.Values) {
	t.Helper()
	var path string
	var query url.Values
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		path, query = r.URL.Path, r.URL.Query()
		w.WriteHeader(status)
		w.Write([]byte(body))
	}))
	t.Cleanup(srv.Close)
	return New(srv.URL, srv.Client(), 30*time.Second), &path, &query
}

func TestMessagesReadsAPage(t *testing.T) {
	body := messages(messagesNext,
		message(4, "1796402145.127361194", testPayee, `{"type":"usage.receipt"}`, oneChunk),
		message(5, "1796402580.373057825", "0.0.11669075", "anything at all", `null`),
	)
	client, path, query := serveMessages(t, http.StatusOK, body)

	page, err := client.Messages(context.Background(), testTopic, 3)
	if err != nil {
		t.Fatal(err)
	}

	if *path != "/api/v1/topics/0.0.11730527/messages" {
		t.Errorf("path = %q", *path)
	}
	want := url.Values{"sequencenumber": {"gt:3"}, "order": {"asc"}, "limit": {"100"}}
	if query.Encode() != want.Encode() {
		t.Errorf("query = %q, want %q", query.Encode(), want.Encode())
	}
	if !page.More || page.Last != 5 || len(page.Messages) != 2 {
		t.Fatalf("page = %+v", page)
	}
	first, second := page.Messages[0], page.Messages[1]
	if first.Sequence != 4 || first.Consensus != 1796402145127361194 || first.Payer != testPayee ||
		string(first.Payload) != `{"type":"usage.receipt"}` {
		t.Errorf("first message = %+v", first)
	}
	if second.Sequence != 5 || second.Payer != "0.0.11669075" || string(second.Payload) != "anything at all" {
		t.Errorf("second message = %+v", second)
	}
}

// The Mirror Node refuses sequencenumber=gt:0, so the first read has no bound.
func TestMessagesFromTheStartSendsNoBound(t *testing.T) {
	client, _, query := serveMessages(t, http.StatusOK, messages("null"))

	page, err := client.Messages(context.Background(), testTopic, 0)
	if err != nil {
		t.Fatal(err)
	}
	if query.Has("sequencenumber") {
		t.Errorf("query = %q, want no sequencenumber", query.Encode())
	}
	if page.More || page.Last != 0 || len(page.Messages) != 0 {
		t.Errorf("page = %+v", page)
	}
}

func TestMessagesRefusesWhatItCannotRead(t *testing.T) {
	const ts = "1796402145.127361194"
	ok := message(4, ts, testPayee, "x", oneChunk)
	tests := []struct {
		name   string
		status int
		body   string
	}{
		{"an error status", http.StatusBadRequest, `{"_status":{"messages":[{"message":"Invalid parameter: sequencenumber"}]}}`},
		{"not JSON", http.StatusOK, `<html>`},
		{"no messages", http.StatusOK, `{"links":{"next":null}}`},
		{"no links", http.StatusOK, `{"messages":[]}`},
		{"a gap after the cursor", http.StatusOK, messages("null", message(5, ts, testPayee, "x", oneChunk))},
		{"a gap inside the page", http.StatusOK, messages("null", ok, message(6, "1796402580.373057825", testPayee, "x", oneChunk))},
		{"the message at the cursor again", http.StatusOK, messages("null", message(3, ts, testPayee, "x", oneChunk))},
		{"no sequence number", http.StatusOK, messages("null", strings.Replace(ok, `"sequence_number":4`, `"sequence_number":null`, 1))},
		{"another topic", http.StatusOK, messages("null", strings.Replace(ok, `"topic_id":"0.0.11730527"`, `"topic_id":"0.0.11726414"`, 1))},
		{"a malformed consensus time", http.StatusOK, messages("null", message(4, "1796402145.12", testPayee, "x", oneChunk))},
		{"consensus times out of order", http.StatusOK, messages("null", ok, message(5, ts, testPayee, "x", oneChunk))},
		{"a malformed payer", http.StatusOK, messages("null", message(4, ts, "0.0.0116", "x", oneChunk))},
		{"no payer", http.StatusOK, messages("null", strings.Replace(ok, `"payer_account_id":"0.0.11716993"`, `"payer_account_id":null`, 1))},
		{"no message", http.StatusOK, messages("null", strings.Replace(ok, `"message":"eA=="`, `"message":null`, 1))},
		{"a message that is not base64", http.StatusOK, messages("null", strings.Replace(ok, `"message":"eA=="`, `"message":"not base64!"`, 1))},
		{"an empty page with a next link", http.StatusOK, messages(messagesNext)},
	}
	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			client, _, _ := serveMessages(t, test.status, test.body)
			if page, err := client.Messages(context.Background(), testTopic, 3); err == nil {
				t.Fatalf("page = %+v, want an error", page)
			}
		})
	}
}
