// Package config reads the gateway settings from the environment.
package config

import (
	"errors"
	"fmt"
	"slices"
	"strconv"
	"strings"
	"time"
)

// MaxNonStreamingTokens is the largest max_tokens the Anthropic SDK accepts
// without streaming (it refuses calls expected to run over 10 minutes).
const MaxNonStreamingTokens = 21000

const minSecretLen = 32

var efforts = []string{"low", "medium", "high", "xhigh", "max"}

type Config struct {
	Addr         string
	Secret       string
	AnthropicKey string
	// Models maps the model name a caller may request to the vendor model ID.
	Models       map[string]string
	MaxTokens    int64
	MaxBodyBytes int64
	Effort       string
	Timeout      time.Duration
}

// Load reads the config through getenv, normally os.Getenv.
func Load(getenv func(string) string) (Config, error) {
	get := func(key, def string) string {
		if v := strings.TrimSpace(getenv(key)); v != "" {
			return v
		}
		return def
	}

	var errs []error
	cfg := Config{
		Addr:         get("VENDOR_GATEWAY_ADDR", "127.0.0.1:8085"),
		Secret:       get("VENDOR_GATEWAY_SECRET", ""),
		AnthropicKey: get("ANTHROPIC_API_KEY", ""),
		Effort:       get("VENDOR_GATEWAY_EFFORT", "low"),
	}

	if len(cfg.Secret) < minSecretLen {
		errs = append(errs, fmt.Errorf("VENDOR_GATEWAY_SECRET must be at least %d characters", minSecretLen))
	}
	if cfg.AnthropicKey == "" {
		errs = append(errs, errors.New("ANTHROPIC_API_KEY is required"))
	}

	models, err := parseModels(get("VENDOR_GATEWAY_MODELS", "claude-opus-5-5"))
	if err != nil {
		errs = append(errs, fmt.Errorf("VENDOR_GATEWAY_MODELS: %w", err))
	}
	cfg.Models = models

	cfg.MaxTokens, err = parseInt(get("VENDOR_GATEWAY_MAX_TOKENS", "8192"), 1, MaxNonStreamingTokens)
	if err != nil {
		errs = append(errs, fmt.Errorf("VENDOR_GATEWAY_MAX_TOKENS: %w", err))
	}
	cfg.MaxBodyBytes, err = parseInt(get("VENDOR_GATEWAY_MAX_BODY_BYTES", "65536"), 1024, 16<<20)
	if err != nil {
		errs = append(errs, fmt.Errorf("VENDOR_GATEWAY_MAX_BODY_BYTES: %w", err))
	}

	if !slices.Contains(efforts, cfg.Effort) {
		errs = append(errs, fmt.Errorf("VENDOR_GATEWAY_EFFORT must be one of %s", strings.Join(efforts, ", ")))
	}

	cfg.Timeout, err = time.ParseDuration(get("VENDOR_GATEWAY_TIMEOUT", "3m"))
	if err == nil && cfg.Timeout <= 0 {
		err = errors.New("must be positive")
	}
	if err != nil {
		errs = append(errs, fmt.Errorf("VENDOR_GATEWAY_TIMEOUT: %w", err))
	}

	return cfg, errors.Join(errs...)
}

// parseModels reads a comma-separated list of "name" or "name=vendor-model".
func parseModels(s string) (map[string]string, error) {
	models := make(map[string]string)
	for entry := range strings.SplitSeq(s, ",") {
		entry = strings.TrimSpace(entry)
		if entry == "" {
			continue
		}
		name, target, found := strings.Cut(entry, "=")
		name, target = strings.TrimSpace(name), strings.TrimSpace(target)
		if !found {
			target = name
		}
		if name == "" || target == "" {
			return nil, fmt.Errorf("bad entry %q", entry)
		}
		if _, dup := models[name]; dup {
			return nil, fmt.Errorf("model %q listed twice", name)
		}
		models[name] = target
	}
	if len(models) == 0 {
		return nil, errors.New("no models listed")
	}
	return models, nil
}

func parseInt(s string, lo, hi int64) (int64, error) {
	n, err := strconv.ParseInt(s, 10, 64)
	if err != nil {
		return 0, fmt.Errorf("not an integer: %q", s)
	}
	if n < lo || n > hi {
		return 0, fmt.Errorf("must be between %d and %d", lo, hi)
	}
	return n, nil
}
