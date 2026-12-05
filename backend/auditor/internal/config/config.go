// Package config reads the settings of the auditor and of its workers from
// the environment.
package config

import (
	"crypto/rand"
	"encoding/hex"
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

// Config is the auditor's.
type Config struct {
	Addr string
	// Token, when not empty, is the bearer token POST /audits requires.
	// Never log it.
	Token string

	// DatabaseURL is the auditor's Postgres: its state and the queue its
	// workers read. It holds the password: never log it.
	DatabaseURL string
	IndexerURL  string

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

	// NamesFile, when not empty, is the policy signer's stand-in name file,
	// where a delisted provider's status is set.
	NamesFile string

	// ENSPrivateKey, when not empty, is the key the auditor writes a
	// delisting to ENS with, on Ethereum Sepolia: 64 hex characters, with or
	// without 0x. Never log it.
	ENSPrivateKey string
	// ENSRPCURL is the Sepolia JSON-RPC endpoint. It may hold an API key in
	// its path: log its host only.
	ENSRPCURL string
	// ENSUniversalResolver is the Universal Resolver's address, through
	// which every resolver is found.
	ENSUniversalResolver string
}

// The defaults of the ENS settings: the public Sepolia RPC packages/shared
// reads through, and the Universal Resolver of viem's sepolia chain.
const (
	DefaultENSRPCURL            = "https://ethereum-sepolia-rpc.publicnode.com"
	DefaultENSUniversalResolver = "0xeEeEEEeE14D718C2B47D9923Deab1335E144EeEe"
)

var (
	ensKey     = regexp.MustCompile(`^(0x)?[0-9a-fA-F]{64}$`)
	ethAddress = regexp.MustCompile(`^0x[0-9a-fA-F]{40}$`)
)

func getter(getenv func(string) string) func(key, def string) string {
	return func(key, def string) string {
		if v := strings.TrimSpace(getenv(key)); v != "" {
			return v
		}
		return def
	}
}

// Load reads the auditor's config through getenv, normally os.Getenv. It
// reports every problem at once.
func Load(getenv func(string) string) (Config, error) {
	get := getter(getenv)
	var errs []error
	cfg := Config{
		Addr:         get("AUDITOR_ADDR", DefaultAddr),
		Token:        get("AUDITOR_TOKEN", ""),
		DatabaseURL:  get("AUDITOR_DATABASE_URL", ""),
		IndexerURL:   strings.TrimRight(get("AUDITOR_INDEXER_URL", ""), "/"),
		RegistryFile: get("AUDITOR_REGISTRY_FILE", "registry.json"),
		Network:      get("AUDITOR_NETWORK", "hedera:testnet"),
		AccountID:    get("AUDITOR_ACCOUNT_ID", ""),
		AccountKey:   get("AUDITOR_ACCOUNT_KEY", ""),
		ReceiptTopic: get("AUDITOR_RECEIPT_TOPIC", ""),
		MirrorURL:    strings.TrimRight(get("AUDITOR_MIRROR_URL", "https://testnet.mirrornode.hedera.com"), "/"),
		NamesFile:    get("AUDITOR_NAMES_FILE", ""),

		ENSPrivateKey:        get("AUDITOR_ENS_PRIVATE_KEY", ""),
		ENSRPCURL:            strings.TrimRight(get("AUDITOR_ENS_RPC_URL", DefaultENSRPCURL), "/"),
		ENSUniversalResolver: get("AUDITOR_ENS_UNIVERSAL_RESOLVER", DefaultENSUniversalResolver),
	}

	if _, _, err := net.SplitHostPort(cfg.Addr); err != nil {
		errs = append(errs, errors.New("AUDITOR_ADDR must look like 127.0.0.1:8082"))
	}
	if err := checkDatabaseURL(cfg.DatabaseURL); err != nil {
		errs = append(errs, fmt.Errorf("AUDITOR_DATABASE_URL: %w", err))
	}
	for _, u := range []struct{ key, value string }{
		{"AUDITOR_INDEXER_URL", cfg.IndexerURL},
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
	// The ENS action is on when the key is set. The other two have
	// defaults, and are checked either way: a typo should show at start.
	if cfg.ENSPrivateKey != "" && !ensKey.MatchString(cfg.ENSPrivateKey) {
		errs = append(errs, errors.New("AUDITOR_ENS_PRIVATE_KEY must be a private key of 64 hex characters, with or without 0x"))
	}
	if err := checkRPCURL(cfg.ENSRPCURL); err != nil {
		errs = append(errs, fmt.Errorf("AUDITOR_ENS_RPC_URL: %w", err))
	}
	if !ethAddress.MatchString(cfg.ENSUniversalResolver) {
		errs = append(errs, errors.New("AUDITOR_ENS_UNIVERSAL_RESOLVER must be an address: 0x and 40 hex characters"))
	}
	// Settings of the auditor that ran the models itself. Their work is the
	// worker's now; saying so beats ignoring them.
	for old, now := range map[string]string{
		"AUDITOR_REFERENCE_URL":     "AUDITOR_WORKER_REFERENCE_URL of an auditor-worker",
		"AUDITOR_REFERENCE_KEY":     "AUDITOR_WORKER_REFERENCE_KEY of an auditor-worker",
		"AUDITOR_REFERENCE_TIMEOUT": "AUDITOR_WORKER_REFERENCE_TIMEOUT of an auditor-worker",
		"AUDITOR_DATA_DIR":          "AUDITOR_DATABASE_URL",
	} {
		if get(old, "") != "" {
			errs = append(errs, fmt.Errorf("%s is no longer read: it is %s now", old, now))
		}
	}

	return cfg, errors.Join(errs...)
}

// Worker is the config of an auditor-worker.
type Worker struct {
	// DatabaseURL is the auditor's Postgres. Never log it.
	DatabaseURL string
	// ID names the worker in the queue and in GET /models. Two running
	// workers must not share one.
	ID string
	// ReferenceURL ends in /v1 or the reference server's equivalent.
	ReferenceURL string
	// ReferenceKey is sent to the reference server as a bearer token when
	// not empty. Never log it.
	ReferenceKey     string
	ReferenceTimeout time.Duration
	// ModelsFile lists the model hashes the reference server has.
	ModelsFile string
	// Lease is how long a claimed job stays this worker's without being
	// extended.
	Lease time.Duration
	// Addr, when not empty, is where the worker serves /healthz.
	Addr string
}

// workerID is what a worker may be called: it is logged and shown.
var workerID = regexp.MustCompile(`^[A-Za-z0-9._-]{1,64}$`)

// LoadWorker reads a worker's config through getenv. hostname, normally
// os.Hostname, names the worker when AUDITOR_WORKER_ID is not set. It
// reports every problem at once.
func LoadWorker(getenv func(string) string, hostname func() (string, error)) (Worker, error) {
	get := getter(getenv)
	var errs []error
	cfg := Worker{
		DatabaseURL:  get("AUDITOR_WORKER_DATABASE_URL", ""),
		ID:           get("AUDITOR_WORKER_ID", ""),
		ReferenceURL: strings.TrimRight(get("AUDITOR_WORKER_REFERENCE_URL", ""), "/"),
		ReferenceKey: get("AUDITOR_WORKER_REFERENCE_KEY", ""),
		ModelsFile:   get("AUDITOR_WORKER_MODELS_FILE", ""),
		Addr:         get("AUDITOR_WORKER_ADDR", ""),
	}
	if err := checkDatabaseURL(cfg.DatabaseURL); err != nil {
		errs = append(errs, fmt.Errorf("AUDITOR_WORKER_DATABASE_URL: %w", err))
	}
	if cfg.ID == "" {
		cfg.ID = defaultWorkerID(hostname)
	} else if !workerID.MatchString(cfg.ID) {
		errs = append(errs, errors.New("AUDITOR_WORKER_ID must be 1 to 64 letters, digits, dots, dashes or underscores"))
	}
	if err := checkURL(cfg.ReferenceURL); err != nil {
		errs = append(errs, fmt.Errorf("AUDITOR_WORKER_REFERENCE_URL: %w", err))
	}
	if cfg.ModelsFile == "" {
		errs = append(errs, errors.New("AUDITOR_WORKER_MODELS_FILE is required: the models the reference server has"))
	}
	if cfg.Addr != "" {
		if _, _, err := net.SplitHostPort(cfg.Addr); err != nil {
			errs = append(errs, errors.New("AUDITOR_WORKER_ADDR must look like 127.0.0.1:8086"))
		}
	}

	var err error
	cfg.ReferenceTimeout, err = parseDuration(get("AUDITOR_WORKER_REFERENCE_TIMEOUT", "120s"), time.Hour)
	if err != nil {
		errs = append(errs, fmt.Errorf("AUDITOR_WORKER_REFERENCE_TIMEOUT: %w", err))
	}
	cfg.Lease, err = parseDuration(get("AUDITOR_WORKER_LEASE", "5m"), 6*time.Hour)
	if err != nil {
		errs = append(errs, fmt.Errorf("AUDITOR_WORKER_LEASE: %w", err))
	} else if cfg.ReferenceTimeout > 0 && cfg.Lease <= 2*cfg.ReferenceTimeout {
		// A job is at most two runs. A lease that can run out during them
		// would hand a job that is still running to another worker.
		errs = append(errs, fmt.Errorf("AUDITOR_WORKER_LEASE: %s must be longer than two reference timeouts (2 x %s)", cfg.Lease, cfg.ReferenceTimeout))
	}

	return cfg, errors.Join(errs...)
}

// defaultWorkerID is the host name plus a random suffix, so that two workers
// on one host, or two containers from one image, do not share an ID.
func defaultWorkerID(hostname func() (string, error)) string {
	host, err := hostname()
	host = regexp.MustCompile(`[^A-Za-z0-9._-]`).ReplaceAllString(host, "-")
	if err != nil || host == "" {
		host = "worker"
	}
	if len(host) > 48 {
		host = host[:48]
	}
	suffix := make([]byte, 4)
	rand.Read(suffix)
	return host + "-" + hex.EncodeToString(suffix)
}

// checkDatabaseURL accepts a postgres URL. Its errors never repeat the
// value, which holds the password.
func checkDatabaseURL(s string) error {
	if s == "" {
		return errors.New("is required")
	}
	u, err := url.Parse(s)
	if err != nil || u.Host == "" || (u.Scheme != "postgres" && u.Scheme != "postgresql") {
		return errors.New("must be a postgres:// URL")
	}
	return nil
}

// checkRPCURL accepts an http or https URL. Hosted RPCs carry an API key in
// the path or the query, so both are allowed and the error never repeats the
// value.
func checkRPCURL(s string) error {
	u, err := url.Parse(s)
	if err != nil || u.Host == "" || (u.Scheme != "http" && u.Scheme != "https") {
		return errors.New("must be an http or https URL")
	}
	return nil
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
