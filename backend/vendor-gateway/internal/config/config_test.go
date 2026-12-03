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
		"VENDOR_GATEWAY_SECRET": testSecret,
		"ANTHROPIC_API_KEY":     "sk-ant-test",
	}))
	if err != nil {
		t.Fatal(err)
	}
	if cfg.Addr != "127.0.0.1:8085" {
		t.Errorf("Addr = %q", cfg.Addr)
	}
	if !maps.Equal(cfg.Models, map[string]string{"claude-opus-5-5": "claude-opus-5-5"}) {
		t.Errorf("Models = %v", cfg.Models)
	}
	if cfg.MaxTokens != 8192 || cfg.MaxBodyBytes != 65536 {
		t.Errorf("MaxTokens = %d, MaxBodyBytes = %d", cfg.MaxTokens, cfg.MaxBodyBytes)
	}
	if cfg.Effort != "low" || cfg.Timeout != 3*time.Minute {
		t.Errorf("Effort = %q, Timeout = %s", cfg.Effort, cfg.Timeout)
	}
}

func TestLoadModels(t *testing.T) {
	cfg, err := Load(env(map[string]string{
		"VENDOR_GATEWAY_SECRET": testSecret,
		"ANTHROPIC_API_KEY":     "sk-ant-test",
		"VENDOR_GATEWAY_MODELS": " claude-opus-5-5 , cheap = claude-haiku-5-5 ,",
	}))
	if err != nil {
		t.Fatal(err)
	}
	want := map[string]string{"claude-opus-5-5": "claude-opus-5-5", "cheap": "claude-haiku-5-5"}
	if !maps.Equal(cfg.Models, want) {
		t.Errorf("Models = %v, want %v", cfg.Models, want)
	}
}

func TestLoadErrors(t *testing.T) {
	tests := []struct {
		name string
		vars map[string]string
		want string
	}{
		{"missing secret", map[string]string{}, "VENDOR_GATEWAY_SECRET"},
		{"short secret", map[string]string{"VENDOR_GATEWAY_SECRET": "short"}, "VENDOR_GATEWAY_SECRET"},
		{"missing key", map[string]string{}, "ANTHROPIC_API_KEY"},
		{"bad model entry", map[string]string{"VENDOR_GATEWAY_MODELS": "a="}, "VENDOR_GATEWAY_MODELS"},
		{"duplicate model", map[string]string{"VENDOR_GATEWAY_MODELS": "a,a=b"}, "listed twice"},
		{"max tokens too large", map[string]string{"VENDOR_GATEWAY_MAX_TOKENS": "64000"}, "VENDOR_GATEWAY_MAX_TOKENS"},
		{"max tokens not a number", map[string]string{"VENDOR_GATEWAY_MAX_TOKENS": "lots"}, "VENDOR_GATEWAY_MAX_TOKENS"},
		{"body limit too small", map[string]string{"VENDOR_GATEWAY_MAX_BODY_BYTES": "10"}, "VENDOR_GATEWAY_MAX_BODY_BYTES"},
		{"bad effort", map[string]string{"VENDOR_GATEWAY_EFFORT": "extreme"}, "VENDOR_GATEWAY_EFFORT"},
		{"bad timeout", map[string]string{"VENDOR_GATEWAY_TIMEOUT": "soon"}, "VENDOR_GATEWAY_TIMEOUT"},
		{"negative timeout", map[string]string{"VENDOR_GATEWAY_TIMEOUT": "-1s"}, "VENDOR_GATEWAY_TIMEOUT"},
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
