// Package fixtures reads the shared message fixtures, packages/shared/fixtures,
// for the tests of the indexer's message readers. Only tests import it.
package fixtures

import (
	"bytes"
	"encoding/json"
	"os"
	"path/filepath"
	"slices"
	"testing"

	"github.com/zelenevn/probono/backend/indexer/internal/jcs"
)

// Dir is the folder of the fixtures, as a test of a package under internal
// finds it.
const Dir = "../../../../packages/shared/fixtures"

// Canonical reads the canonical form of every valid fixture, by fixture name.
// It skips the test when the fixtures are not here: the indexer was copied
// out of the repository.
func Canonical(t testing.TB) map[string]string {
	t.Helper()
	raw, err := os.ReadFile(filepath.Join(Dir, "expected-canonical.json"))
	if err != nil {
		t.Skipf("shared fixtures are not here (the indexer was copied out of the repo): %v", err)
	}
	var index map[string]struct {
		Canonical string `json:"canonical"`
	}
	if err := json.Unmarshal(raw, &index); err != nil {
		t.Fatal(err)
	}
	out := make(map[string]string, len(index))
	for name, entry := range index {
		out[name] = entry.Canonical
	}
	return out
}

// Canonicalize writes any JSON value with sorted keys and no whitespace,
// numbers as they were written. The invalid fixtures are written for people;
// written this way, a reader refuses each for what it holds, not for its
// layout. The fixtures' keys are ASCII, so byte order is the order RFC 8785
// asks for.
func Canonicalize(t testing.TB, raw []byte) []byte {
	t.Helper()
	decoder := json.NewDecoder(bytes.NewReader(raw))
	decoder.UseNumber()
	var value any
	if err := decoder.Decode(&value); err != nil {
		t.Fatal(err)
	}
	var b bytes.Buffer
	var write func(v any)
	write = func(v any) {
		switch v := v.(type) {
		case map[string]any:
			keys := make([]string, 0, len(v))
			for k := range v {
				keys = append(keys, k)
			}
			slices.Sort(keys)
			b.WriteByte('{')
			for i, k := range keys {
				if i > 0 {
					b.WriteByte(',')
				}
				jcs.WriteString(&b, k)
				b.WriteByte(':')
				write(v[k])
			}
			b.WriteByte('}')
		case []any:
			b.WriteByte('[')
			for i, item := range v {
				if i > 0 {
					b.WriteByte(',')
				}
				write(item)
			}
			b.WriteByte(']')
		case string:
			jcs.WriteString(&b, v)
		case json.Number:
			b.WriteString(string(v))
		case bool:
			if v {
				b.WriteString("true")
			} else {
				b.WriteString("false")
			}
		case nil:
			b.WriteString("null")
		default:
			t.Fatalf("unexpected value %T in a fixture", v)
		}
	}
	write(value)
	return b.Bytes()
}
