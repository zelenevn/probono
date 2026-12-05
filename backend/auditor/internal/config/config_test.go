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
	"AUDITOR_INDEXER_URL":   "http://localhost:8084/",
	"AUDITOR_REFERENCE_URL": "http://localhost:11434/v1/",
	"AUDITOR_ACCOUNT_ID":    "0.0.5005",
	"AUDITOR_ACCOUNT_KEY":   "302e-not-a-real-key",
	"AUDITOR_RECEIPT_TOPIC": "0.0.11730527",
}

func TestLoadDefaults(t *testing.T) {
	cfg, err := Load(env(required))
	if err != nil {
		t.Fatal(err)
	}
	want := Config{
		Addr:             "127.0.0.1:8082",
		IndexerURL:       "http://localhost:8084",
		ReferenceURL:     "http://localhost:11434/v1",
		ReferenceTimeout: 120 * time.Second,
		RegistryFile:     "registry.json",
		Network:          "hedera:testnet",
		AccountID:        "0.0.5005",
		AccountKey:       "302e-not-a-real-key",
		ReceiptTopic:     "0.0.11730527",
		MirrorURL:        "https://testnet.mirrornode.hedera.com",
		DataDir:          "data",
	}
	if cfg != want {
		t.Errorf("Load = %+v\nwant   %+v", cfg, want)
	}
}

func TestLoadOverrides(t *testing.T) {
	vars := maps.Clone(required)
	maps.Copy(vars, map[string]string{
		"AUDITOR_ADDR":              "0.0.0.0:9000",
		"AUDITOR_TOKEN":             " secret ",
		"AUDITOR_REFERENCE_KEY":     "sk-test",
		"AUDITOR_REFERENCE_TIMEOUT": "45s",
		"AUDITOR_REGISTRY_FILE":     "/etc/auditor/registry.json",
		"AUDITOR_NETWORK":           "hedera:mainnet",
		"AUDITOR_MIRROR_URL":        "https://mainnet.mirrornode.hedera.com/",
		"AUDITOR_DATA_DIR":          "/var/lib/auditor",
		"AUDITOR_NAMES_FILE":        "/etc/auditor/names.json",
	})
	cfg, err := Load(env(vars))
	if err != nil {
		t.Fatal(err)
	}
	want := Config{
		Addr:             "0.0.0.0:9000",
		Token:            "secret",
		IndexerURL:       "http://localhost:8084",
		ReferenceURL:     "http://localhost:11434/v1",
		ReferenceKey:     "sk-test",
		ReferenceTimeout: 45 * time.Second,
		RegistryFile:     "/etc/auditor/registry.json",
		Network:          "hedera:mainnet",
		AccountID:        "0.0.5005",
		AccountKey:       "302e-not-a-real-key",
		ReceiptTopic:     "0.0.11730527",
		MirrorURL:        "https://mainnet.mirrornode.hedera.com",
		DataDir:          "/var/lib/auditor",
		NamesFile:        "/etc/auditor/names.json",
	}
	if cfg != want {
		t.Errorf("Load = %+v\nwant   %+v", cfg, want)
	}
}

func TestLoadReportsEveryMissingSetting(t *testing.T) {
	_, err := Load(env(nil))
	if err == nil {
		t.Fatal("an empty environment loaded")
	}
	for _, want := range []string{
		"AUDITOR_INDEXER_URL: is required",
		"AUDITOR_REFERENCE_URL: is required",
		"AUDITOR_ACCOUNT_ID must be",
		"AUDITOR_ACCOUNT_KEY is required",
		"AUDITOR_RECEIPT_TOPIC must be",
	} {
		if !strings.Contains(err.Error(), want) {
			t.Errorf("err lacks %q:\n%v", want, err)
		}
	}
	// Each required setting is reported when it alone is missing.
	for key := range required {
		vars := maps.Clone(required)
		delete(vars, key)
		if _, err := Load(env(vars)); err == nil || !strings.Contains(err.Error(), key) {
			t.Errorf("without %s: err = %v", key, err)
		}
	}
}

func TestLoadReportsBadValuesTogether(t *testing.T) {
	vars := maps.Clone(required)
	maps.Copy(vars, map[string]string{
		"AUDITOR_ADDR":              "8082",
		"AUDITOR_INDEXER_URL":       "ftp://indexer",
		"AUDITOR_REFERENCE_URL":     "http://user:pass@localhost/v1",
		"AUDITOR_MIRROR_URL":        "https://mirror.example/?x=1",
		"AUDITOR_NETWORK":           "hedera:local",
		"AUDITOR_ACCOUNT_ID":        "0.0.05",
		"AUDITOR_RECEIPT_TOPIC":     "receipts",
		"AUDITOR_REFERENCE_TIMEOUT": "soon",
	})
	_, err := Load(env(vars))
	if err == nil {
		t.Fatal("bad values loaded")
	}
	for _, want := range []string{
		"AUDITOR_ADDR must look like",
		"AUDITOR_INDEXER_URL: must be an http or https URL",
		"AUDITOR_REFERENCE_URL: must not contain credentials",
		"AUDITOR_MIRROR_URL: must not have a query",
		"AUDITOR_NETWORK must be",
		"AUDITOR_ACCOUNT_ID must be",
		"AUDITOR_RECEIPT_TOPIC must be",
		`AUDITOR_REFERENCE_TIMEOUT: not a duration: "soon"`,
	} {
		if !strings.Contains(err.Error(), want) {
			t.Errorf("err lacks %q:\n%v", want, err)
		}
	}
	// No secret is echoed.
	if strings.Contains(err.Error(), "pass@") || strings.Contains(err.Error(), required["AUDITOR_ACCOUNT_KEY"]) {
		t.Errorf("the error holds a secret: %v", err)
	}

	vars = maps.Clone(required)
	vars["AUDITOR_REFERENCE_TIMEOUT"] = "0s"
	if _, err := Load(env(vars)); err == nil || !strings.Contains(err.Error(), "must be positive") {
		t.Errorf("zero timeout: err = %v", err)
	}
}
