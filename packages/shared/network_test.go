//go:build network

package shared

import (
	"context"
	"encoding/json"
	"os"
	"reflect"
	"testing"
	"time"
)

type scratchRecord struct {
	TopicID  string `json:"topicId"`
	Messages []struct {
		SequenceNumber     int64  `json:"sequenceNumber"`
		ConsensusTimestamp string `json:"consensusTimestamp"`
		Payer              string `json:"payer"`
		Canonical          string `json:"canonical"`
	} `json:"messages"`
}

func loadScratchRecord(t *testing.T) scratchRecord {
	t.Helper()
	raw, err := os.ReadFile(".network/scratch.json")
	if err != nil {
		t.Fatalf("run npm run test:network first: %v", err)
	}
	var record scratchRecord
	if err := json.Unmarshal(raw, &record); err != nil {
		t.Fatal(err)
	}
	return record
}

func summarize(t *testing.T, read TopicRead) []any {
	t.Helper()
	var out []any
	for _, m := range read.Messages {
		encoded, err := EncodeMessage(m.Message)
		if err != nil {
			t.Fatal(err)
		}
		out = append(out, []any{m.SequenceNumber, m.ConsensusTimestamp, m.Payer, string(encoded)})
	}
	return out
}

func TestGoReaderMatchesTheTypeScriptRoundTrip(t *testing.T) {
	record := loadScratchRecord(t)
	ctx, cancel := context.WithTimeout(context.Background(), time.Minute)
	defer cancel()
	config, err := LoadConfig()
	if err != nil {
		t.Fatal(err)
	}
	whole, err := ReadTopic(ctx, ReadOptions{TopicID: record.TopicID, FromSequence: 1, MirrorNodeURL: config.MirrorNodeURL})
	if err != nil {
		t.Fatal(err)
	}
	if len(whole.Rejected) != 0 {
		t.Fatalf("rejected: %+v", whole.Rejected)
	}
	var want []any
	for _, m := range record.Messages {
		want = append(want, []any{m.SequenceNumber, m.ConsensusTimestamp, m.Payer, m.Canonical})
	}
	if got := summarize(t, whole); !reflect.DeepEqual(got, want) {
		t.Fatalf("Go read differs from the TypeScript read:\n got  %v\n want %v", got, want)
	}
	types := map[string]bool{}
	for _, m := range whole.Messages {
		types[m.Message.MessageType()] = true
	}
	if all, _ := MessageTypes(); len(types) != len(all) {
		t.Fatalf("expected one message of each of %d types, got %v", len(all), types)
	}
	paged, err := ReadTopic(ctx, ReadOptions{TopicID: record.TopicID, FromSequence: 1, PageSize: 3})
	if err != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(summarize(t, paged), want) {
		t.Fatal("paged read differs")
	}
}
