package config

import (
	"maps"
	"slices"
	"strings"
	"testing"
	"time"
)

const testDatabaseURL = "postgres://indexer:secret-password@localhost:5432/indexer"

// env returns a getenv over the required settings with overrides applied; an
// empty override unsets the key.
func env(overrides map[string]string) func(string) string {
	values := map[string]string{
		"INDEXER_DATABASE_URL":     testDatabaseURL,
		"INDEXER_ESCROW_ACCOUNT":   "0.0.11669075",
		"INDEXER_OPERATOR_ACCOUNT": "0.0.11700642",
	}
	maps.Copy(values, overrides)
	return func(key string) string { return values[key] }
}

func TestLoadDefaults(t *testing.T) {
	cfg, err := Load(env(nil))
	if err != nil {
		t.Fatal(err)
	}
	want := Config{
		Addr:          "127.0.0.1:8084",
		DatabaseURL:   testDatabaseURL,
		MirrorURL:     "https://testnet.mirrornode.hedera.com",
		Asset:         "0.0.429274",
		Symbol:        "USDC",
		Decimals:      6,
		Escrow:        []string{"0.0.11669075"},
		PollInterval:  time.Minute,
		ReceiptTopic:  "0.0.11726414",
		ReceiptWindow: 5 * time.Minute,
		RequestFeed:   "0.0.11726411",
		Operator:      "0.0.11700642",
		CORSOrigins:   []string{"*"},
	}
	if cfg.Addr != want.Addr || cfg.DatabaseURL != want.DatabaseURL || cfg.MirrorURL != want.MirrorURL ||
		cfg.Asset != want.Asset || cfg.Symbol != want.Symbol || cfg.Decimals != want.Decimals ||
		!slices.Equal(cfg.Escrow, want.Escrow) || cfg.PollInterval != want.PollInterval ||
		cfg.ReceiptTopic != want.ReceiptTopic || cfg.ReceiptWindow != want.ReceiptWindow ||
		cfg.RequestFeed != want.RequestFeed || cfg.Operator != want.Operator ||
		!slices.Equal(cfg.CORSOrigins, want.CORSOrigins) {
		t.Errorf("config = %+v, want %+v", cfg, want)
	}
}

func TestLoadSettings(t *testing.T) {
	cfg, err := Load(env(map[string]string{
		"INDEXER_ADDR":             "0.0.0.0:9000",
		"INDEXER_MIRROR_URL":       "https://mainnet.mirrornode.hedera.com/",
		"INDEXER_ASSET":            "0.0.0",
		"INDEXER_ESCROW_ACCOUNT":   " 0.0.11669075, 0.0.11719024 ,,0.0.11669075",
		"INDEXER_POLL_INTERVAL":    "500ms",
		"INDEXER_RECEIPT_TOPIC":    "0.0.11730527",
		"INDEXER_RECEIPT_WINDOW":   "90s",
		"INDEXER_REQUEST_FEED":     "0.0.11730600",
		"INDEXER_OPERATOR_ACCOUNT": " 0.0.7162784 ",
		"INDEXER_CORS_ORIGINS":     "https://app.example.com, http://localhost:5173",
	}))
	if err != nil {
		t.Fatal(err)
	}
	if cfg.Addr != "0.0.0.0:9000" || cfg.MirrorURL != "https://mainnet.mirrornode.hedera.com" {
		t.Errorf("addr %q, mirror %q", cfg.Addr, cfg.MirrorURL)
	}
	if cfg.Asset != HBAR || cfg.Symbol != "HBAR" || cfg.Decimals != 8 {
		t.Errorf("asset %q %q %d", cfg.Asset, cfg.Symbol, cfg.Decimals)
	}
	// Labs' accounts stand in for the escrow until it exists.
	if !slices.Equal(cfg.Escrow, []string{"0.0.11669075", "0.0.11719024"}) {
		t.Errorf("escrow = %v", cfg.Escrow)
	}
	if cfg.PollInterval != 500*time.Millisecond {
		t.Errorf("poll interval = %v", cfg.PollInterval)
	}
	if cfg.ReceiptTopic != "0.0.11730527" || cfg.ReceiptWindow != 90*time.Second {
		t.Errorf("receipt topic %q, window %v", cfg.ReceiptTopic, cfg.ReceiptWindow)
	}
	if cfg.RequestFeed != "0.0.11730600" || cfg.Operator != "0.0.7162784" {
		t.Errorf("request feed %q, operator %q", cfg.RequestFeed, cfg.Operator)
	}
	if !slices.Equal(cfg.CORSOrigins, []string{"https://app.example.com", "http://localhost:5173"}) {
		t.Errorf("origins = %v", cfg.CORSOrigins)
	}
}

func TestLoadUnknownToken(t *testing.T) {
	if _, err := Load(env(map[string]string{"INDEXER_ASSET": "0.0.456858"})); err == nil {
		t.Error("an unknown token without a symbol and decimals was accepted")
	}
	cfg, err := Load(env(map[string]string{
		"INDEXER_ASSET":          "0.0.456858",
		"INDEXER_ASSET_SYMBOL":   "USDC",
		"INDEXER_ASSET_DECIMALS": "6",
	}))
	if err != nil {
		t.Fatal(err)
	}
	if cfg.Symbol != "USDC" || cfg.Decimals != 6 {
		t.Errorf("asset %q %d", cfg.Symbol, cfg.Decimals)
	}
}

func TestLoadErrors(t *testing.T) {
	tests := []struct {
		name  string
		key   string
		value string
	}{
		{"no database URL", "INDEXER_DATABASE_URL", ""},
		{"a database URL of another kind", "INDEXER_DATABASE_URL", "mysql://indexer:secret-password@localhost/indexer"},
		{"a mirror URL with a query", "INDEXER_MIRROR_URL", "https://testnet.mirrornode.hedera.com?x=1"},
		{"an asset that is not an ID", "INDEXER_ASSET", "USDC"},
		{"decimals out of range", "INDEXER_ASSET_DECIMALS", "19"},
		{"a symbol with a space", "INDEXER_ASSET_SYMBOL", "US DC"},
		{"no escrow account", "INDEXER_ESCROW_ACCOUNT", ""},
		{"only separators", "INDEXER_ESCROW_ACCOUNT", " , ,"},
		{"an account with a leading zero", "INDEXER_ESCROW_ACCOUNT", "0.0.011669075"},
		{"the HBAR ID as an account", "INDEXER_ESCROW_ACCOUNT", "0.0.0"},
		{"no operator account", "INDEXER_OPERATOR_ACCOUNT", ""},
		{"several operator accounts", "INDEXER_OPERATOR_ACCOUNT", "0.0.11700642,0.0.11669075"},
		{"an operator with a leading zero", "INDEXER_OPERATOR_ACCOUNT", "0.0.011700642"},
		{"the HBAR ID as the operator", "INDEXER_OPERATOR_ACCOUNT", "0.0.0"},
		{"a receipt topic that is not an ID", "INDEXER_RECEIPT_TOPIC", "receipts"},
		{"the HBAR ID as a topic", "INDEXER_RECEIPT_TOPIC", "0.0.0"},
		{"a request feed that is not an ID", "INDEXER_REQUEST_FEED", "requests"},
		{"the HBAR ID as the request feed", "INDEXER_REQUEST_FEED", "0.0.0"},
		{"a zero poll interval", "INDEXER_POLL_INTERVAL", "0s"},
		{"a poll interval that is not a duration", "INDEXER_POLL_INTERVAL", "3"},
		{"a negative receipt window", "INDEXER_RECEIPT_WINDOW", "-5m"},
		{"a receipt window over a day", "INDEXER_RECEIPT_WINDOW", "25h"},
		{"an origin with a path", "INDEXER_CORS_ORIGINS", "https://app.example.com/"},
		{"an origin without a scheme", "INDEXER_CORS_ORIGINS", "app.example.com"},
		{"a wildcard among origins", "INDEXER_CORS_ORIGINS", "*,https://app.example.com"},
	}
	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			_, err := Load(env(map[string]string{test.key: test.value}))
			if err == nil {
				t.Fatal("no error")
			}
			if !strings.Contains(err.Error(), test.key) {
				t.Errorf("error does not name %s: %v", test.key, err)
			}
			// The database URL holds the password.
			if strings.Contains(err.Error(), "secret-password") {
				t.Errorf("error holds the password: %v", err)
			}
		})
	}
}
