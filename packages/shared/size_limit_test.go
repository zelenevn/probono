package shared

import (
	"encoding/json"
	"testing"
)

func TestSizeLimitVector(t *testing.T) {
	var vector struct {
		Limit    int             `json:"limit"`
		Accepted json.RawMessage `json:"accepted"`
		Refused  json.RawMessage `json:"refused"`
	}
	loadVectors(t, "size-limit.json", &vector)
	if vector.Limit != MaxMessageBytes {
		t.Fatalf("limit %d, MaxMessageBytes %d", vector.Limit, MaxMessageBytes)
	}

	accepted, err := ValidateValue(decodeInput(t, vector.Accepted))
	if err != nil {
		t.Fatalf("1024-byte message refused: %v", err)
	}
	encoded, err := EncodeMessage(accepted)
	if err != nil {
		t.Fatal(err)
	}
	if len(encoded) != 1024 {
		t.Fatalf("expected 1024 bytes, got %d", len(encoded))
	}
	if _, err := DecodeMessage(encoded); err != nil {
		t.Fatalf("1024 bytes refused when reading: %v", err)
	}

	refused := decodeInput(t, vector.Refused)
	if _, err := ValidateValue(refused); reasonOf(err) != TooLarge {
		t.Fatalf("expected too_large when writing, got %v", err)
	}
	canonical, err := Canonicalize(refused)
	if err != nil {
		t.Fatal(err)
	}
	if len(canonical) != 1025 {
		t.Fatalf("expected 1025 bytes, got %d", len(canonical))
	}
	if _, err := DecodeMessage([]byte(canonical)); reasonOf(err) != TooLarge {
		t.Fatalf("expected too_large when reading, got %v", err)
	}
}
