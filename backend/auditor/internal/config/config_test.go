package config

import (
	"errors"
	"maps"
	"strings"
	"testing"
	"time"
)

func env(vars map[string]string) func(string) string {
	return func(key string) string { return vars[key] }
}

const databaseURL = "postgres://auditor:s3cret-pw@localhost:5432/auditor"

var required = map[string]string{
	"AUDITOR_DATABASE_URL":  databaseURL,
	"AUDITOR_INDEXER_URL":   "http://localhost:8084/",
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
		Addr:         "127.0.0.1:8082",
		DatabaseURL:  databaseURL,
		IndexerURL:   "http://localhost:8084",
		RegistryFile: "registry.json",
		Network:      "hedera:testnet",
		AccountID:    "0.0.5005",
		AccountKey:   "302e-not-a-real-key",
		ReceiptTopic: "0.0.11730527",
		MirrorURL:    "https://testnet.mirrornode.hedera.com",
	}
	if cfg != want {
		t.Errorf("Load = %+v\nwant   %+v", cfg, want)
	}
}

func TestLoadOverrides(t *testing.T) {
	vars := maps.Clone(required)
	maps.Copy(vars, map[string]string{
		"AUDITOR_ADDR":          "0.0.0.0:9000",
		"AUDITOR_TOKEN":         " secret ",
		"AUDITOR_REGISTRY_FILE": "/etc/auditor/registry.json",
		"AUDITOR_NETWORK":       "hedera:mainnet",
		"AUDITOR_MIRROR_URL":    "https://mainnet.mirrornode.hedera.com/",
		"AUDITOR_NAMES_FILE":    "/etc/auditor/names.json",
	})
	cfg, err := Load(env(vars))
	if err != nil {
		t.Fatal(err)
	}
	want := Config{
		Addr:         "0.0.0.0:9000",
		Token:        "secret",
		DatabaseURL:  databaseURL,
		IndexerURL:   "http://localhost:8084",
		RegistryFile: "/etc/auditor/registry.json",
		Network:      "hedera:mainnet",
		AccountID:    "0.0.5005",
		AccountKey:   "302e-not-a-real-key",
		ReceiptTopic: "0.0.11730527",
		MirrorURL:    "https://mainnet.mirrornode.hedera.com",
		NamesFile:    "/etc/auditor/names.json",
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
		"AUDITOR_DATABASE_URL: is required",
		"AUDITOR_INDEXER_URL: is required",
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
		"AUDITOR_ADDR":          "8082",
		"AUDITOR_DATABASE_URL":  "mysql://auditor:s3cret-pw@localhost/auditor",
		"AUDITOR_INDEXER_URL":   "http://user:pass@indexer",
		"AUDITOR_MIRROR_URL":    "https://mirror.example/?x=1",
		"AUDITOR_NETWORK":       "hedera:local",
		"AUDITOR_ACCOUNT_ID":    "0.0.05",
		"AUDITOR_RECEIPT_TOPIC": "receipts",
	})
	_, err := Load(env(vars))
	if err == nil {
		t.Fatal("bad values loaded")
	}
	for _, want := range []string{
		"AUDITOR_ADDR must look like",
		"AUDITOR_DATABASE_URL: must be a postgres:// URL",
		"AUDITOR_INDEXER_URL: must not contain credentials",
		"AUDITOR_MIRROR_URL: must not have a query",
		"AUDITOR_NETWORK must be",
		"AUDITOR_ACCOUNT_ID must be",
		"AUDITOR_RECEIPT_TOPIC must be",
	} {
		if !strings.Contains(err.Error(), want) {
			t.Errorf("err lacks %q:\n%v", want, err)
		}
	}
	// No secret is echoed.
	for _, secret := range []string{"pass@", "s3cret-pw", required["AUDITOR_ACCOUNT_KEY"]} {
		if strings.Contains(err.Error(), secret) {
			t.Errorf("the error holds a secret: %v", err)
		}
	}
}

// The settings of the auditor that ran the models itself are refused by
// name, not silently ignored.
func TestLoadRefusesTheOldSettings(t *testing.T) {
	for _, old := range []string{"AUDITOR_REFERENCE_URL", "AUDITOR_REFERENCE_KEY", "AUDITOR_REFERENCE_TIMEOUT", "AUDITOR_DATA_DIR"} {
		vars := maps.Clone(required)
		vars[old] = "sk-old-value"
		_, err := Load(env(vars))
		if err == nil || !strings.Contains(err.Error(), old+" is no longer read") || strings.Contains(err.Error(), "sk-old-value") {
			t.Errorf("%s: err = %v", old, err)
		}
	}
}

func host() (string, error) { return "ref box.local", nil }

var workerRequired = map[string]string{
	"AUDITOR_WORKER_DATABASE_URL":  databaseURL,
	"AUDITOR_WORKER_REFERENCE_URL": "http://localhost:11434/v1/",
	"AUDITOR_WORKER_MODELS_FILE":   "worker-models.json",
}

func TestLoadWorkerDefaults(t *testing.T) {
	cfg, err := LoadWorker(env(workerRequired), host)
	if err != nil {
		t.Fatal(err)
	}
	// Host name, cleaned, plus eight random hex characters.
	if !strings.HasPrefix(cfg.ID, "ref-box.local-") || len(cfg.ID) != len("ref-box.local-")+8 || !workerID.MatchString(cfg.ID) {
		t.Errorf("ID = %q", cfg.ID)
	}
	other, _ := LoadWorker(env(workerRequired), host)
	if other.ID == cfg.ID {
		t.Error("two workers on one host got the same default ID")
	}
	cfg.ID = ""
	want := Worker{
		DatabaseURL:      databaseURL,
		ReferenceURL:     "http://localhost:11434/v1",
		ReferenceTimeout: 120 * time.Second,
		ModelsFile:       "worker-models.json",
		Lease:            5 * time.Minute,
	}
	if cfg != want {
		t.Errorf("LoadWorker = %+v\nwant         %+v", cfg, want)
	}

	// A host that has no name still gives an ID.
	cfg, err = LoadWorker(env(workerRequired), func() (string, error) { return "", errors.New("no name") })
	if err != nil || !strings.HasPrefix(cfg.ID, "worker-") {
		t.Errorf("without a host name: %q, %v", cfg.ID, err)
	}
}

func TestLoadWorkerOverrides(t *testing.T) {
	vars := maps.Clone(workerRequired)
	maps.Copy(vars, map[string]string{
		"AUDITOR_WORKER_ID":                "gpu-1",
		"AUDITOR_WORKER_REFERENCE_KEY":     "sk-test",
		"AUDITOR_WORKER_REFERENCE_TIMEOUT": "30s",
		"AUDITOR_WORKER_LEASE":             "61s",
		"AUDITOR_WORKER_ADDR":              "0.0.0.0:8086",
	})
	cfg, err := LoadWorker(env(vars), host)
	if err != nil {
		t.Fatal(err)
	}
	want := Worker{
		DatabaseURL:      databaseURL,
		ID:               "gpu-1",
		ReferenceURL:     "http://localhost:11434/v1",
		ReferenceKey:     "sk-test",
		ReferenceTimeout: 30 * time.Second,
		ModelsFile:       "worker-models.json",
		Lease:            61 * time.Second,
		Addr:             "0.0.0.0:8086",
	}
	if cfg != want {
		t.Errorf("LoadWorker = %+v\nwant         %+v", cfg, want)
	}
}

func TestLoadWorkerReportsProblemsTogether(t *testing.T) {
	_, err := LoadWorker(env(nil), host)
	for _, want := range []string{
		"AUDITOR_WORKER_DATABASE_URL: is required",
		"AUDITOR_WORKER_REFERENCE_URL: is required",
		"AUDITOR_WORKER_MODELS_FILE is required",
	} {
		if err == nil || !strings.Contains(err.Error(), want) {
			t.Errorf("err lacks %q:\n%v", want, err)
		}
	}

	vars := maps.Clone(workerRequired)
	maps.Copy(vars, map[string]string{
		"AUDITOR_WORKER_DATABASE_URL":      "auditor:s3cret-pw@localhost",
		"AUDITOR_WORKER_ID":                "gpu 1",
		"AUDITOR_WORKER_REFERENCE_URL":     "http://user:pass@localhost/v1",
		"AUDITOR_WORKER_REFERENCE_TIMEOUT": "soon",
		"AUDITOR_WORKER_ADDR":              "8086",
	})
	_, err = LoadWorker(env(vars), host)
	for _, want := range []string{
		"AUDITOR_WORKER_DATABASE_URL: must be a postgres:// URL",
		"AUDITOR_WORKER_ID must be",
		"AUDITOR_WORKER_REFERENCE_URL: must not contain credentials",
		`AUDITOR_WORKER_REFERENCE_TIMEOUT: not a duration: "soon"`,
		"AUDITOR_WORKER_ADDR must look like",
	} {
		if err == nil || !strings.Contains(err.Error(), want) {
			t.Errorf("err lacks %q:\n%v", want, err)
		}
	}
	if strings.Contains(err.Error(), "s3cret-pw") || strings.Contains(err.Error(), "pass@") {
		t.Errorf("the error holds a secret: %v", err)
	}
}

// The lease must outlast the two runs a job can take.
func TestLoadWorkerLease(t *testing.T) {
	tests := []struct {
		timeout, lease string
		wantErr        string
	}{
		{"120s", "5m", ""},
		{"120s", "241s", ""},
		{"120s", "4m", "must be longer than two reference timeouts"},
		{"3m", "5m", "must be longer than two reference timeouts"},
		{"10s", "20s", "must be longer than two reference timeouts"},
		{"10s", "21s", ""},
		{"10s", "0s", "must be positive"},
		{"10s", "later", "not a duration"},
	}
	for _, tt := range tests {
		vars := maps.Clone(workerRequired)
		vars["AUDITOR_WORKER_REFERENCE_TIMEOUT"], vars["AUDITOR_WORKER_LEASE"] = tt.timeout, tt.lease
		_, err := LoadWorker(env(vars), host)
		switch {
		case tt.wantErr == "" && err != nil:
			t.Errorf("timeout %s, lease %s: %v", tt.timeout, tt.lease, err)
		case tt.wantErr != "" && (err == nil || !strings.Contains(err.Error(), "AUDITOR_WORKER_LEASE") || !strings.Contains(err.Error(), tt.wantErr)):
			t.Errorf("timeout %s, lease %s: err = %v, want %q", tt.timeout, tt.lease, err, tt.wantErr)
		}
	}
}
