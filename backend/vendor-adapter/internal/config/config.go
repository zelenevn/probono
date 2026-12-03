// Package config reads the adapter settings from the environment.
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

const (
	Anthropic = "anthropic"
	OpenAI    = "openai"
)

// OmitEffort leaves reasoning_effort out of OpenAI requests, for models that
// do not take it.
const OmitEffort = "omit"

const minSecretLen = 32

var (
	vendors          = []string{Anthropic, OpenAI}
	anthropicEfforts = []string{"low", "medium", "high", "xhigh", "max"}
	openAIEfforts    = []string{"none", "minimal", "low", "medium", "high", "xhigh", "max", OmitEffort}
)

// Model is the vendor model behind a model name callers may request.
type Model struct {
	Vendor string
	ID     string
}

type Config struct {
	Addr         string
	Secret       string
	AnthropicKey string
	OpenAIKey    string
	Models       map[string]Model
	MaxTokens    int64
	MaxBodyBytes int64
	// AnthropicEffort is sent as output_config.effort.
	AnthropicEffort string
	// OpenAIEffort is sent as reasoning_effort, unless it is OmitEffort.
	OpenAIEffort string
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
		Addr:            get("VENDOR_ADAPTER_ADDR", "127.0.0.1:8085"),
		Secret:          get("VENDOR_ADAPTER_SECRET", ""),
		AnthropicKey:    get("ANTHROPIC_API_KEY", ""),
		OpenAIKey:       get("OPENAI_API_KEY", ""),
		AnthropicEffort: get("VENDOR_ADAPTER_ANTHROPIC_EFFORT", "low"),
		OpenAIEffort:    get("VENDOR_ADAPTER_OPENAI_REASONING_EFFORT", "low"),
	}

	if len(cfg.Secret) < minSecretLen {
		errs = append(errs, fmt.Errorf("VENDOR_ADAPTER_SECRET must be at least %d characters", minSecretLen))
	}

	models, err := parseModels(get("VENDOR_ADAPTER_MODELS", "anthropic:claude-opus-5-5"))
	if err != nil {
		errs = append(errs, fmt.Errorf("VENDOR_ADAPTER_MODELS: %w", err))
	}
	cfg.Models = models
	if cfg.Uses(Anthropic) && cfg.AnthropicKey == "" {
		errs = append(errs, errors.New("ANTHROPIC_API_KEY is required for the anthropic models in VENDOR_ADAPTER_MODELS"))
	}
	if cfg.Uses(OpenAI) && cfg.OpenAIKey == "" {
		errs = append(errs, errors.New("OPENAI_API_KEY is required for the openai models in VENDOR_ADAPTER_MODELS"))
	}

	cfg.MaxTokens, err = parseInt(get("VENDOR_ADAPTER_MAX_TOKENS", "8192"), 1, MaxNonStreamingTokens)
	if err != nil {
		errs = append(errs, fmt.Errorf("VENDOR_ADAPTER_MAX_TOKENS: %w", err))
	}
	cfg.MaxBodyBytes, err = parseInt(get("VENDOR_ADAPTER_MAX_BODY_BYTES", "65536"), 1024, 16<<20)
	if err != nil {
		errs = append(errs, fmt.Errorf("VENDOR_ADAPTER_MAX_BODY_BYTES: %w", err))
	}

	if !slices.Contains(anthropicEfforts, cfg.AnthropicEffort) {
		errs = append(errs, fmt.Errorf("VENDOR_ADAPTER_ANTHROPIC_EFFORT must be one of %s", strings.Join(anthropicEfforts, ", ")))
	}
	if !slices.Contains(openAIEfforts, cfg.OpenAIEffort) {
		errs = append(errs, fmt.Errorf("VENDOR_ADAPTER_OPENAI_REASONING_EFFORT must be one of %s", strings.Join(openAIEfforts, ", ")))
	}

	cfg.Timeout, err = time.ParseDuration(get("VENDOR_ADAPTER_TIMEOUT", "3m"))
	if err == nil && cfg.Timeout <= 0 {
		err = errors.New("must be positive")
	}
	if err != nil {
		errs = append(errs, fmt.Errorf("VENDOR_ADAPTER_TIMEOUT: %w", err))
	}

	return cfg, errors.Join(errs...)
}

// Uses reports whether any listed model is served by vendor.
func (c Config) Uses(vendor string) bool {
	for _, m := range c.Models {
		if m.Vendor == vendor {
			return true
		}
	}
	return false
}

// parseModels reads a comma-separated list of "vendor:model" or
// "name=vendor:model". Without a name, callers request the model by its ID.
func parseModels(s string) (map[string]Model, error) {
	models := make(map[string]Model)
	for entry := range strings.SplitSeq(s, ",") {
		entry = strings.TrimSpace(entry)
		if entry == "" {
			continue
		}
		name, target, named := strings.Cut(entry, "=")
		if !named {
			target = entry
		}
		vendor, id, _ := strings.Cut(target, ":")
		m := Model{Vendor: strings.TrimSpace(vendor), ID: strings.TrimSpace(id)}
		name = strings.TrimSpace(name)
		if !named {
			name = m.ID
		}
		if name == "" || m.ID == "" {
			return nil, fmt.Errorf("bad entry %q, want vendor:model or name=vendor:model", entry)
		}
		if !slices.Contains(vendors, m.Vendor) {
			return nil, fmt.Errorf("entry %q: vendor must be one of %s", entry, strings.Join(vendors, ", "))
		}
		if _, dup := models[name]; dup {
			return nil, fmt.Errorf("model %q listed twice", name)
		}
		models[name] = m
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
