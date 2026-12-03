package config

import (
	"maps"
	"strings"
	"testing"
	"time"
)

const testSecret = "0123456789abcdef0123456789abcdef"

func env(vars map[string]string) func(string) string {
	return func(key string) string { return vars[key] }
}

func TestLoadDefaults(t *testing.T) {
	cfg, err := Load(env(map[string]string{
		"VENDOR_ADAPTER_SECRET": testSecret,
		"ANTHROPIC_API_KEY":     "sk-ant-test",
	}))
	if err != nil {
		t.Fatal(err)
	}
	if cfg.Addr != "127.0.0.1:8085" {
		t.Errorf("Addr = %q", cfg.Addr)
	}
	if !maps.Equal(cfg.Models, map[string]Model{"claude-opus-5-5": {Anthropic, "claude-opus-5-5"}}) {
		t.Errorf("Models = %v", cfg.Models)
	}
	if !cfg.Uses(Anthropic) || cfg.Uses(OpenAI) {
		t.Errorf("Uses: anthropic %v, openai %v", cfg.Uses(Anthropic), cfg.Uses(OpenAI))
	}
	if cfg.MaxTokens != 8192 || cfg.MaxBodyBytes != 65536 {
		t.Errorf("MaxTokens = %d, MaxBodyBytes = %d", cfg.MaxTokens, cfg.MaxBodyBytes)
	}
	if cfg.AnthropicEffort != "low" || cfg.OpenAIEffort != "low" || cfg.Timeout != 3*time.Minute {
		t.Errorf("AnthropicEffort = %q, OpenAIEffort = %q, Timeout = %s", cfg.AnthropicEffort, cfg.OpenAIEffort, cfg.Timeout)
	}
}

func TestLoadModels(t *testing.T) {
	cfg, err := Load(env(map[string]string{
		"VENDOR_ADAPTER_SECRET": testSecret,
		"ANTHROPIC_API_KEY":     "sk-ant-test",
		"OPENAI_API_KEY":        "sk-proj-test",
		"VENDOR_ADAPTER_MODELS": " anthropic:claude-opus-5-5 , cheap = anthropic:claude-haiku-5-5 ,openai:gpt-5.5, tuned=openai:ft:gpt-5.4-mini:org::abc",
	}))
	if err != nil {
		t.Fatal(err)
	}
	want := map[string]Model{
		"claude-opus-5-5": {Anthropic, "claude-opus-5-5"},
		"cheap":           {Anthropic, "claude-haiku-5-5"},
		"gpt-5.5":         {OpenAI, "gpt-5.5"},
		"tuned":           {OpenAI, "ft:gpt-5.4-mini:org::abc"},
	}
	if !maps.Equal(cfg.Models, want) {
		t.Errorf("Models = %v, want %v", cfg.Models, want)
	}
}

func TestLoadOnlyOpenAI(t *testing.T) {
	cfg, err := Load(env(map[string]string{
		"VENDOR_ADAPTER_SECRET":                  testSecret,
		"OPENAI_API_KEY":                         "sk-proj-test",
		"VENDOR_ADAPTER_MODELS":                  "openai:gpt-5.5",
		"VENDOR_ADAPTER_OPENAI_REASONING_EFFORT": "omit",
	}))
	if err != nil {
		t.Fatal(err)
	}
	if cfg.Uses(Anthropic) || cfg.OpenAIEffort != OmitEffort {
		t.Errorf("Uses(anthropic) = %v, OpenAIEffort = %q", cfg.Uses(Anthropic), cfg.OpenAIEffort)
	}
}

func TestLoadErrors(t *testing.T) {
	tests := []struct {
		name string
		vars map[string]string
		want string
	}{
		{"missing secret", map[string]string{}, "VENDOR_ADAPTER_SECRET"},
		{"short secret", map[string]string{"VENDOR_ADAPTER_SECRET": "short"}, "VENDOR_ADAPTER_SECRET"},
		{"missing anthropic key", map[string]string{}, "ANTHROPIC_API_KEY"},
		{"missing openai key", map[string]string{"VENDOR_ADAPTER_MODELS": "openai:gpt-5.5"}, "OPENAI_API_KEY"},
		{"no vendor", map[string]string{"VENDOR_ADAPTER_MODELS": "claude-opus-5-5"}, "want vendor:model"},
		{"unknown vendor", map[string]string{"VENDOR_ADAPTER_MODELS": "google:gemini"}, "vendor must be one of"},
		{"no model id", map[string]string{"VENDOR_ADAPTER_MODELS": "a=openai:"}, "bad entry"},
		{"no name", map[string]string{"VENDOR_ADAPTER_MODELS": "=openai:gpt-5.5"}, "bad entry"},
		{"duplicate model", map[string]string{"VENDOR_ADAPTER_MODELS": "openai:a,a=anthropic:b"}, "listed twice"},
		{"no models", map[string]string{"VENDOR_ADAPTER_MODELS": " , "}, "no models listed"},
		{"max tokens too large", map[string]string{"VENDOR_ADAPTER_MAX_TOKENS": "64000"}, "VENDOR_ADAPTER_MAX_TOKENS"},
		{"max tokens not a number", map[string]string{"VENDOR_ADAPTER_MAX_TOKENS": "lots"}, "VENDOR_ADAPTER_MAX_TOKENS"},
		{"body limit too small", map[string]string{"VENDOR_ADAPTER_MAX_BODY_BYTES": "10"}, "VENDOR_ADAPTER_MAX_BODY_BYTES"},
		{"bad anthropic effort", map[string]string{"VENDOR_ADAPTER_ANTHROPIC_EFFORT": "minimal"}, "VENDOR_ADAPTER_ANTHROPIC_EFFORT"},
		{"bad openai effort", map[string]string{"VENDOR_ADAPTER_OPENAI_REASONING_EFFORT": "extreme"}, "VENDOR_ADAPTER_OPENAI_REASONING_EFFORT"},
		{"bad timeout", map[string]string{"VENDOR_ADAPTER_TIMEOUT": "soon"}, "VENDOR_ADAPTER_TIMEOUT"},
		{"negative timeout", map[string]string{"VENDOR_ADAPTER_TIMEOUT": "-1s"}, "VENDOR_ADAPTER_TIMEOUT"},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			_, err := Load(env(tt.vars))
			if err == nil || !strings.Contains(err.Error(), tt.want) {
				t.Fatalf("err = %v, want mention of %q", err, tt.want)
			}
		})
	}
}
