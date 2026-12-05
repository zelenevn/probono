// Package config reads the auditor settings from the environment.
package config

import (
	"errors"
	"fmt"
	"net"
	"net/url"
	"regexp"
	"strings"
	"time"
)

// DefaultAddr is where the auditor listens when AUDITOR_ADDR is not set.
const DefaultAddr = "127.0.0.1:8082"

// entityID is the shared schema's account: no leading zeros, so IDs compare
// as strings with what the Mirror Node prints.
var entityID = regexp.MustCompile(`^0\.0\.[1-9][0-9]*$`)

// networks are the networks the Hedera SDK has node lists for.
var networks = map[string]bool{"hedera:testnet": true, "hedera:mainnet": true, "hedera:previewnet": true}

type Config struct {
	Addr string
	// Token, when not empty, is the bearer token POST /audits requires.
	// Never log it.
	Token string

	IndexerURL string
	// ReferenceURL ends in /v1 or the reference server's equivalent.
	ReferenceURL string
	// ReferenceKey is sent to the reference server as a bearer token when
	// not empty. Never log it.
	ReferenceKey     string
	ReferenceTimeout time.Duration

	RegistryFile string

	Network string
	// AccountID is the auditor's own Hedera account: it signs and pays for
	// every message the auditor posts, and is how readers know them.
	AccountID string
	// AccountKey is its private key. Never log it.
	AccountKey string
	// ReceiptTopic is the HCS topic the indexer reads receipts from; the
	// auditor posts its verdicts there.
	ReceiptTopic string
	MirrorURL    string

	// DataDir holds the audits and the outbox.
	DataDir string
	// NamesFile, when not empty, is the policy signer's stand-in name file,
	// where a delisted provider's status is set.
	NamesFile string
}

// Load reads the config through getenv, normally os.Getenv. It reports every
// problem at once.
func Load(getenv func(string) string) (Config, error) {
	get := func(key, def string) string {
		if v := strings.TrimSpace(getenv(key)); v != "" {
			return v
		}
		return def
	}

	var errs []error
	cfg := Config{
		Addr:         get("AUDITOR_ADDR", DefaultAddr),
		Token:        get("AUDITOR_TOKEN", ""),
		IndexerURL:   strings.TrimRight(get("AUDITOR_INDEXER_URL", ""), "/"),
		ReferenceURL: strings.TrimRight(get("AUDITOR_REFERENCE_URL", ""), "/"),
		ReferenceKey: get("AUDITOR_REFERENCE_KEY", ""),
		RegistryFile: get("AUDITOR_REGISTRY_FILE", "registry.json"),
		Network:      get("AUDITOR_NETWORK", "hedera:testnet"),
		AccountID:    get("AUDITOR_ACCOUNT_ID", ""),
		AccountKey:   get("AUDITOR_ACCOUNT_KEY", ""),
		ReceiptTopic: get("AUDITOR_RECEIPT_TOPIC", ""),
		MirrorURL:    strings.TrimRight(get("AUDITOR_MIRROR_URL", "https://testnet.mirrornode.hedera.com"), "/"),
		DataDir:      get("AUDITOR_DATA_DIR", "data"),
		NamesFile:    get("AUDITOR_NAMES_FILE", ""),
	}

	if _, _, err := net.SplitHostPort(cfg.Addr); err != nil {
		errs = append(errs, errors.New("AUDITOR_ADDR must look like 127.0.0.1:8082"))
	}
	for _, u := range []struct{ key, value string }{
		{"AUDITOR_INDEXER_URL", cfg.IndexerURL},
		{"AUDITOR_REFERENCE_URL", cfg.ReferenceURL},
		{"AUDITOR_MIRROR_URL", cfg.MirrorURL},
	} {
		if err := checkURL(u.value); err != nil {
			errs = append(errs, fmt.Errorf("%s: %w", u.key, err))
		}
	}
	if !networks[cfg.Network] {
		errs = append(errs, errors.New("AUDITOR_NETWORK must be hedera:testnet, hedera:mainnet or hedera:previewnet"))
	}
	if !entityID.MatchString(cfg.AccountID) {
		errs = append(errs, errors.New("AUDITOR_ACCOUNT_ID must be an account ID like 0.0.1234"))
	}
	if cfg.AccountKey == "" {
		errs = append(errs, errors.New("AUDITOR_ACCOUNT_KEY is required: the private key of AUDITOR_ACCOUNT_ID"))
	}
	if !entityID.MatchString(cfg.ReceiptTopic) {
		errs = append(errs, errors.New("AUDITOR_RECEIPT_TOPIC must be a topic ID like 0.0.1234: the topic the indexer reads receipts from"))
	}

	var err error
	cfg.ReferenceTimeout, err = parseDuration(get("AUDITOR_REFERENCE_TIMEOUT", "120s"), time.Hour)
	if err != nil {
		errs = append(errs, fmt.Errorf("AUDITOR_REFERENCE_TIMEOUT: %w", err))
	}

	return cfg, errors.Join(errs...)
}

// checkURL accepts an absolute http or https URL without credentials, so a
// URL can be logged as it is.
func checkURL(s string) error {
	if s == "" {
		return errors.New("is required")
	}
	u, err := url.Parse(s)
	if err != nil || u.Host == "" || (u.Scheme != "http" && u.Scheme != "https") {
		return errors.New("must be an http or https URL")
	}
	if u.User != nil {
		return errors.New("must not contain credentials")
	}
	if u.RawQuery != "" || u.Fragment != "" {
		return errors.New("must not have a query or a fragment")
	}
	return nil
}

func parseDuration(s string, hi time.Duration) (time.Duration, error) {
	d, err := time.ParseDuration(s)
	if err != nil {
		return 0, fmt.Errorf("not a duration: %q", s)
	}
	if d <= 0 || d > hi {
		return 0, fmt.Errorf("must be positive and at most %s", hi)
	}
	return d, nil
}
