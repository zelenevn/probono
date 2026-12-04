package shared

import (
	"bytes"
	"encoding/json"
	"errors"
	"io/fs"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

type fixture struct {
	path     string
	msgType  string
	expected string
	value    any
}

func readJSONFile(t *testing.T, path string) any {
	t.Helper()
	raw, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	decoder := json.NewDecoder(bytes.NewReader(raw))
	decoder.UseNumber()
	var value any
	if err := decoder.Decode(&value); err != nil {
		t.Fatalf("%s: %v", path, err)
	}
	return value
}

func loadFixtures(t *testing.T) []fixture {
	t.Helper()
	var fixtures []fixture
	err := filepath.WalkDir("fixtures", func(path string, entry fs.DirEntry, err error) error {
		if err != nil || entry.IsDir() || !strings.HasSuffix(path, ".json") {
			return err
		}
		parts := strings.Split(filepath.ToSlash(path), "/")
		if len(parts) < 4 {
			return nil
		}
		expected := "ok"
		if parts[2] == "invalid" {
			expected = parts[3]
		}
		fixtures = append(fixtures, fixture{
			path:     strings.Join(parts[1:], "/"),
			msgType:  parts[1],
			expected: expected,
			value:    readJSONFile(t, path),
		})
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
	return fixtures
}

func reasonOf(err error) ReasonCode {
	var validationError *ValidationError
	if errors.As(err, &validationError) {
		return validationError.Reason
	}
	return ""
}

func TestFixturesCoverEveryMessageType(t *testing.T) {
	fixtures := loadFixtures(t)
	types, err := MessageTypes()
	if err != nil {
		t.Fatal(err)
	}
	if len(types) != 10 {
		t.Fatalf("expected 10 message types, got %v", types)
	}
	for _, msgType := range types {
		valid, invalid := 0, 0
		for _, f := range fixtures {
			if f.msgType != msgType {
				continue
			}
			if f.expected == "ok" {
				valid++
			} else {
				invalid++
			}
		}
		if valid < 1 || invalid < 2 {
			t.Errorf("%s has %d valid and %d invalid fixtures", msgType, valid, invalid)
		}
	}
}

func TestFixtures(t *testing.T) {
	for _, f := range loadFixtures(t) {
		t.Run(f.path, func(t *testing.T) {
			message, err := ValidateValue(f.value)
			if f.expected == "ok" {
				if err != nil {
					t.Fatalf("expected valid, got %v", err)
				}
				if message.MessageType() != f.msgType {
					t.Fatalf("decoded as %s", message.MessageType())
				}
				return
			}
			if got := reasonOf(err); string(got) != f.expected {
				t.Fatalf("expected %s, got %q (%v)", f.expected, got, err)
			}
			var validationError *ValidationError
			if errors.As(err, &validationError) && validationError.Detail == "" {
				t.Fatal("validation error has no detail")
			}
		})
	}
}

func TestValidFixturesRoundTripToTheSharedCanonicalString(t *testing.T) {
	var expected map[string]struct {
		Canonical string `json:"canonical"`
		SHA256    string `json:"sha256"`
	}
	raw, err := os.ReadFile("fixtures/expected-canonical.json")
	if err != nil {
		t.Fatal(err)
	}
	if err := json.Unmarshal(raw, &expected); err != nil {
		t.Fatal(err)
	}
	seen := 0
	for _, f := range loadFixtures(t) {
		if f.expected != "ok" {
			continue
		}
		seen++
		want, ok := expected[f.path]
		if !ok {
			t.Fatalf("%s is missing from expected-canonical.json; run npm run generate", f.path)
		}
		message, err := ValidateValue(f.value)
		if err != nil {
			t.Fatalf("%s: %v", f.path, err)
		}
		encoded, err := EncodeMessage(message)
		if err != nil {
			t.Fatalf("%s: %v", f.path, err)
		}
		if string(encoded) != want.Canonical {
			t.Errorf("%s:\n got  %s\n want %s", f.path, encoded, want.Canonical)
		}
		if SHA256Hex(encoded) != want.SHA256 {
			t.Errorf("%s: hash differs", f.path)
		}
		decoded, err := DecodeMessage(encoded)
		if err != nil {
			t.Fatalf("%s: decode of canonical bytes failed: %v", f.path, err)
		}
		if decoded.MessageType() != f.msgType {
			t.Errorf("%s: decoded as %s", f.path, decoded.MessageType())
		}
	}
	if seen != len(expected) {
		t.Fatalf("expected-canonical.json has %d entries, fixtures have %d", len(expected), seen)
	}
}

func TestValidateValueStructuralReasons(t *testing.T) {
	cases := map[string]struct {
		value any
		want  ReasonCode
	}{
		"a string":           {"grant.request", NotAnObject},
		"an array":           {[]any{}, NotAnObject},
		"null":               {nil, NotAnObject},
		"missing v":          {map[string]any{"type": "grant.result"}, UnsupportedVersion},
		"missing type":       {map[string]any{"v": json.Number("1")}, UnknownType},
		"type is a number":   {map[string]any{"v": json.Number("1"), "type": json.Number("3")}, UnknownType},
		"v written as 1.0":   {map[string]any{"v": json.Number("1.0"), "type": "nope"}, UnknownType},
		"v written as 1e400": {map[string]any{"v": json.Number("1e400"), "type": "grant.result"}, UnsupportedVersion},
	}
	for name, c := range cases {
		t.Run(name, func(t *testing.T) {
			_, err := ValidateValue(c.value)
			if got := reasonOf(err); got != c.want {
				t.Fatalf("expected %s, got %q (%v)", c.want, got, err)
			}
		})
	}
}

func TestDecodeMessageRefusals(t *testing.T) {
	canonical := `{"resultHash":"` + strings.Repeat("e5", 32) + `","resultUri":"https://example.org/r.json","grantId":"g-0001","type":"grant.result","v":1}`
	cases := map[string]struct {
		raw  []byte
		want ReasonCode
	}{
		"over 1024 bytes":      {bytes.Repeat([]byte(" "), 1025), TooLarge},
		"invalid UTF-8":        {[]byte{'{', 0xff, '}'}, InvalidJSON},
		"broken JSON":          {[]byte(`{"v":1,`), InvalidJSON},
		"trailing data":        {[]byte(`{} {}`), InvalidJSON},
		"keys out of order":    {[]byte(canonical), NotCanonical},
		"byte order mark":      {append([]byte{0xef, 0xbb, 0xbf}, '{', '}'), InvalidJSON},
		"empty input":          {[]byte{}, InvalidJSON},
		"unknown message type": {[]byte(`{"type":"x","v":1}`), UnknownType},
	}
	for name, c := range cases {
		t.Run(name, func(t *testing.T) {
			_, err := DecodeMessage(c.raw)
			if got := reasonOf(err); got != c.want {
				t.Fatalf("expected %s, got %q (%v)", c.want, got, err)
			}
		})
	}
}

func TestEncodeMessageRefusesInvalidMessages(t *testing.T) {
	_, err := EncodeMessage(ProviderDelisted{V: 1, Type: "provider.delisted", Provider: "Bad.eth", Reason: "x"})
	if reasonOf(err) != SchemaViolation {
		t.Fatalf("expected schema_violation, got %v", err)
	}
	_, err = EncodeMessage(ProviderDelisted{V: 1, Type: "provider.delisted", Provider: "ok.eth", Reason: "bad \xff utf-8"})
	if reasonOf(err) != NotCanonical {
		t.Fatalf("expected not_canonical, got %v", err)
	}
}
