package config

import (
	"maps"
	"strings"
	"testing"
	"time"
)

func env(vars map[string]string) func(string) string {
	return func(key string) string { return vars[key] }
}

var required = map[string]string{
	"PROVIDER_GATEWAY_UPSTREAM_URL": "http://localhost:11434/v1/",
	"PROVIDER_GATEWAY_PAY_TO":       "0.0.1234",
}

func TestLoadDefaults(t *testing.T) {
	cfg, err := Load(env(required))
	if err != nil {
		t.Fatal(err)
	}
	want := Config{
		Addr:              "127.0.0.1:8083",
		PublicURL:         "http://127.0.0.1:8083",
		UpstreamURL:       "http://localhost:11434/v1",
		PricesFile:        "prices.json",
		Network:           "hedera:testnet",
		Asset:             HBAR,
		PayTo:             "0.0.1234",
		FacilitatorURL:    "https://api.testnet.blocky402.com",
		MirrorURL:         "https://testnet.mirrornode.hedera.com",
		MaxTimeoutSeconds: 180,
		MaxBodyBytes:      1 << 20,
		MaxInFlight:       16,
		UpstreamTimeout:   75 * time.Second,
		ConfirmTimeout:    30 * time.Second,
		ModelsRefresh:     5 * time.Minute,
		ReceiptsDir:       "receipts",
	}
	if cfg != want {
		t.Errorf("Load = %+v\nwant   %+v", cfg, want)
	}
}

func TestLoadOverrides(t *testing.T) {
	vars := maps.Clone(required)
	maps.Copy(vars, map[string]string{
		"PROVIDER_GATEWAY_ADDR":             "0.0.0.0:9000",
		"PROVIDER_GATEWAY_PUBLIC_URL":       "https://gw.example.org/",
		"PROVIDER_GATEWAY_UPSTREAM_KEY":     " sk-test ",
		"PROVIDER_GATEWAY_ASSET":            "0.0.429274",
		"PROVIDER_GATEWAY_FEE_PAYER":        "0.0.7162784",
		"PROVIDER_GATEWAY_UPSTREAM_TIMEOUT": "20s",
	})
	cfg, err := Load(env(vars))
	if err != nil {
		t.Fatal(err)
	}
	if cfg.Addr != "0.0.0.0:9000" || cfg.PublicURL != "https://gw.example.org" {
		t.Errorf("Addr = %q, PublicURL = %q", cfg.Addr, cfg.PublicURL)
	}
	if cfg.UpstreamKey != "sk-test" || cfg.Asset != "0.0.429274" || cfg.FeePayer != "0.0.7162784" {
		t.Errorf("UpstreamKey = %q, Asset = %q, FeePayer = %q", cfg.UpstreamKey, cfg.Asset, cfg.FeePayer)
	}
	if cfg.UpstreamTimeout != 20*time.Second {
		t.Errorf("UpstreamTimeout = %s", cfg.UpstreamTimeout)
	}
}

func TestLoadErrors(t *testing.T) {
	tests := []struct {
		name string
		set  map[string]string
		want string
	}{
		{"no upstream", map[string]string{"PROVIDER_GATEWAY_UPSTREAM_URL": ""}, "PROVIDER_GATEWAY_UPSTREAM_URL: is required"},
		{"upstream not a URL", map[string]string{"PROVIDER_GATEWAY_UPSTREAM_URL": "localhost:11434"}, "PROVIDER_GATEWAY_UPSTREAM_URL: must be an http or https URL"},
		{"key inside the URL", map[string]string{"PROVIDER_GATEWAY_UPSTREAM_URL": "https://user:pass@api.example.org/v1"}, "PROVIDER_GATEWAY_UPSTREAM_URL: must not contain credentials"},
		{"key in the query", map[string]string{"PROVIDER_GATEWAY_UPSTREAM_URL": "https://api.example.org/v1?key=abc"}, "PROVIDER_GATEWAY_UPSTREAM_URL: must not have a query"},
		{"no payee", map[string]string{"PROVIDER_GATEWAY_PAY_TO": ""}, "PROVIDER_GATEWAY_PAY_TO"},
		{"payee is not an account", map[string]string{"PROVIDER_GATEWAY_PAY_TO": "0x1234"}, "PROVIDER_GATEWAY_PAY_TO"},
		{"payee is the HBAR asset", map[string]string{"PROVIDER_GATEWAY_PAY_TO": "0.0.0"}, "PROVIDER_GATEWAY_PAY_TO"},
		{"payee with a leading zero", map[string]string{"PROVIDER_GATEWAY_PAY_TO": "0.0.01234"}, "PROVIDER_GATEWAY_PAY_TO"},
		{"payee is the fee payer", map[string]string{"PROVIDER_GATEWAY_FEE_PAYER": "0.0.1234"}, "must not be the fee payer"},
		{"no paid request allowed", map[string]string{"PROVIDER_GATEWAY_MAX_IN_FLIGHT": "0"}, "PROVIDER_GATEWAY_MAX_IN_FLIGHT"},
		{"bad asset", map[string]string{"PROVIDER_GATEWAY_ASSET": "USDC"}, "PROVIDER_GATEWAY_ASSET"},
		{"bad fee payer", map[string]string{"PROVIDER_GATEWAY_FEE_PAYER": "abc"}, "PROVIDER_GATEWAY_FEE_PAYER"},
		{"bad network", map[string]string{"PROVIDER_GATEWAY_NETWORK": "eip155:1"}, "PROVIDER_GATEWAY_NETWORK"},
		{"validity above a transaction's life", map[string]string{"PROVIDER_GATEWAY_MAX_TIMEOUT_SECONDS": "181"}, "PROVIDER_GATEWAY_MAX_TIMEOUT_SECONDS: must be between 1 and 180"},
		{"body cap too small", map[string]string{"PROVIDER_GATEWAY_MAX_BODY_BYTES": "10"}, "PROVIDER_GATEWAY_MAX_BODY_BYTES"},
		{"upstream timeout above a transaction's life", map[string]string{"PROVIDER_GATEWAY_UPSTREAM_TIMEOUT": "4m"}, "PROVIDER_GATEWAY_UPSTREAM_TIMEOUT: must be positive and at most 3m0s"},
		{"zero confirm timeout", map[string]string{"PROVIDER_GATEWAY_CONFIRM_TIMEOUT": "0s"}, "PROVIDER_GATEWAY_CONFIRM_TIMEOUT"},
		{"refresh is not a duration", map[string]string{"PROVIDER_GATEWAY_MODELS_REFRESH": "often"}, "PROVIDER_GATEWAY_MODELS_REFRESH: not a duration"},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			vars := maps.Clone(required)
			maps.Copy(vars, tt.set)
			_, err := Load(env(vars))
			if err == nil || !strings.Contains(err.Error(), tt.want) {
				t.Errorf("Load error = %v, want it to contain %q", err, tt.want)
			}
		})
	}
}

func TestLoadReportsEveryError(t *testing.T) {
	_, err := Load(env(nil))
	if err == nil {
		t.Fatal("Load accepted an empty environment")
	}
	for _, want := range []string{"PROVIDER_GATEWAY_UPSTREAM_URL", "PROVIDER_GATEWAY_PAY_TO"} {
		if !strings.Contains(err.Error(), want) {
			t.Errorf("error %q does not mention %s", err, want)
		}
	}
}

func TestLoadReceipts(t *testing.T) {
	on := maps.Clone(required)
	maps.Copy(on, map[string]string{
		"PROVIDER_GATEWAY_ACCOUNT_KEY":   " 0xabc123 ",
		"PROVIDER_GATEWAY_PROVIDER_NAME": "node-1.probono.eth",
		"PROVIDER_GATEWAY_RECEIPT_TOPIC": "0.0.11726414",
		"PROVIDER_GATEWAY_RECEIPTS_DIR":  "/var/lib/receipts",
		"PROVIDER_GATEWAY_DB_URL":        " postgres://gateway:db-secret-pw@db:5432/gateway ",
	})
	cfg, err := Load(env(on))
	if err != nil {
		t.Fatal(err)
	}
	if cfg.AccountKey != "0xabc123" || cfg.ProviderName != "node-1.probono.eth" ||
		cfg.ReceiptTopic != "0.0.11726414" || cfg.ReceiptsDir != "/var/lib/receipts" ||
		cfg.DatabaseURL != "postgres://gateway:db-secret-pw@db:5432/gateway" {
		t.Errorf("receipt settings = %q %q %q", cfg.ProviderName, cfg.ReceiptTopic, cfg.ReceiptsDir)
	}
	off := maps.Clone(required)
	off["PROVIDER_GATEWAY_PROVIDER_NAME"] = "Not A Name"
	off["PROVIDER_GATEWAY_DB_URL"] = "not a url"
	if _, err := Load(env(off)); err != nil {
		t.Errorf("receipts off: %v", err)
	}

	tests := []struct {
		name, key, value, want string
	}{
		{"no name", "PROVIDER_GATEWAY_PROVIDER_NAME", "", "PROVIDER_GATEWAY_PROVIDER_NAME"},
		{"name not ENS", "PROVIDER_GATEWAY_PROVIDER_NAME", "node.example.org", "PROVIDER_GATEWAY_PROVIDER_NAME"},
		{"upper-case name", "PROVIDER_GATEWAY_PROVIDER_NAME", "Node.eth", "PROVIDER_GATEWAY_PROVIDER_NAME"},
		{"long name", "PROVIDER_GATEWAY_PROVIDER_NAME", strings.Repeat("a", 77) + ".eth", "PROVIDER_GATEWAY_PROVIDER_NAME"},
		{"no topic", "PROVIDER_GATEWAY_RECEIPT_TOPIC", "", "PROVIDER_GATEWAY_RECEIPT_TOPIC"},
		{"topic not an ID", "PROVIDER_GATEWAY_RECEIPT_TOPIC", "receipts", "PROVIDER_GATEWAY_RECEIPT_TOPIC"},
		{"network without nodes", "PROVIDER_GATEWAY_NETWORK", "hedera:local", "PROVIDER_GATEWAY_NETWORK"},
		{"no database", "PROVIDER_GATEWAY_DB_URL", "", "PROVIDER_GATEWAY_DB_URL"},
		{"database not postgres", "PROVIDER_GATEWAY_DB_URL", "mysql://gateway:db-secret-pw@db/gateway", "PROVIDER_GATEWAY_DB_URL"},
		{"database without host", "PROVIDER_GATEWAY_DB_URL", "postgres://gateway:db-secret-pw@/gateway", "PROVIDER_GATEWAY_DB_URL"},
	}
	for _, tt := range tests {
		vars := maps.Clone(on)
		vars[tt.key] = tt.value
		_, err := Load(env(vars))
		if err == nil || !strings.Contains(err.Error(), tt.want) {
			t.Errorf("%s: err = %v, want one naming %s", tt.name, err, tt.want)
		}
		if err != nil && strings.Contains(err.Error(), "abc123") {
			t.Errorf("%s: the error holds the key: %v", tt.name, err)
		}
		if err != nil && strings.Contains(err.Error(), "db-secret-pw") {
			t.Errorf("%s: the error holds the database password: %v", tt.name, err)
		}
	}
}
