package registry

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

const hash = "f6f6f6f6f6f6f6f6f6f6f6f6f6f6f6f6f6f6f6f6f6f6f6f6f6f6f6f6f6f6f6f6"

func TestExampleLoads(t *testing.T) {
	r, err := Load(filepath.Join("..", "..", "registry.example.json"))
	if err != nil {
		t.Fatal(err)
	}
	if got := r.Models[hash]; got != (Model{Name: "llama3.2:3b"}) {
		t.Errorf("model = %+v", got)
	}
	if got := r.Providers["open-models.providers.probono.eth"].Account; got != "0.0.1234" {
		t.Errorf("account = %q", got)
	}
	if names := r.ProviderNames(); len(names) != 2 {
		t.Errorf("names = %v", names)
	}
}

func TestLoadMissingFile(t *testing.T) {
	if _, err := Load(filepath.Join(t.TempDir(), "none.json")); err == nil {
		t.Error("a missing file loaded")
	}
	path := filepath.Join(t.TempDir(), "registry.json")
	os.WriteFile(path, []byte("{"), 0o600)
	if _, err := Load(path); err == nil || !strings.Contains(err.Error(), path) {
		t.Errorf("err = %v", err)
	}
}

func TestParseRefusals(t *testing.T) {
	tests := []struct {
		name, body string
		want       []string
	}{
		{"empty registry is fine", `{"models":{},"providers":{}}`, nil},
		{"not JSON", `nope`, []string{"not the expected JSON"}},
		{"unknown field", `{"models":{},"providers":{},"extra":1}`, []string{"not the expected JSON"}},
		{"trailing data", `{"models":{},"providers":{}} {}`, []string{"data after"}},
		{"missing sections", `{}`, []string{"models is missing", "providers is missing"}},
		{"bad hash", `{"models":{"F6":{"name":"m"}},"providers":{}}`, []string{"64 lowercase hex"}},
		{"the hash of private models", `{"models":{"` + strings.Repeat("0", 64) + `":{"name":"m"}},"providers":{}}`,
			[]string{"private (vendor) models, which are never audited"}},
		{"model without a name", `{"models":{"` + hash + `":{}},"providers":{}}`,
			[]string{"name must have"}},
		{"a model with the reference name the worker now holds", `{"models":{"` + hash + `":{"name":"m","reference":"m"}},"providers":{}}`,
			[]string{`unknown field "reference"`}},
		{"model name too long", `{"models":{"` + hash + `":{"name":"` + strings.Repeat("m", 65) + `"}},"providers":{}}`,
			[]string{"name must have"}},
		{"bad provider name", `{"models":{},"providers":{"Node.eth":{"account":"0.0.5"}}}`, []string{"lowercase ENS name"}},
		{"bad account", `{"models":{},"providers":{"a.eth":{"account":"0.0.05"}}}`, []string{"account must look like"}},
		{"one account, two names", `{"models":{},"providers":{"a.eth":{"account":"0.0.5"},"b.eth":{"account":"0.0.5"}}}`,
			[]string{`account 0.0.5 is already "a.eth"`}},
		{"every problem at once", `{"models":{"zz":{"name":"m"}},"providers":{"a.eth":{"account":"x"}}}`,
			[]string{"64 lowercase hex", "account must look like"}},
	}
	for _, tt := range tests {
		_, err := Parse([]byte(tt.body))
		if len(tt.want) == 0 {
			if err != nil {
				t.Errorf("%s: %v", tt.name, err)
			}
			continue
		}
		for _, want := range tt.want {
			if err == nil || !strings.Contains(err.Error(), want) {
				t.Errorf("%s: err = %v, want %q", tt.name, err, want)
			}
		}
	}
}

func TestWorkerModels(t *testing.T) {
	models, err := LoadWorkerModels(filepath.Join("..", "..", "worker-models.example.json"))
	if err != nil {
		t.Fatal(err)
	}
	if len(models) != 1 || models[hash] != "llama3.2:3b" {
		t.Errorf("models = %v", models)
	}
	if _, err := LoadWorkerModels(filepath.Join(t.TempDir(), "none.json")); err == nil {
		t.Error("a missing file loaded")
	}
	tests := []struct {
		name, body string
		want       []string
	}{
		{"not JSON", `nope`, []string{"not the expected JSON"}},
		{"no model", `{}`, []string{"lists no model"}},
		{"unknown field", `{"` + hash + `":{"reference":"m","name":"m"}}`, []string{"not the expected JSON"}},
		{"trailing data", `{"` + hash + `":{"reference":"m"}} {}`, []string{"data after"}},
		{"every problem at once", `{"zz":{"reference":"m"},"` + hash + `":{}}`, []string{"64 lowercase hex", "reference is missing"}},
	}
	for _, tt := range tests {
		_, err := ParseWorkerModels([]byte(tt.body))
		for _, want := range tt.want {
			if err == nil || !strings.Contains(err.Error(), want) {
				t.Errorf("%s: err = %v, want %q", tt.name, err, want)
			}
		}
	}
}
