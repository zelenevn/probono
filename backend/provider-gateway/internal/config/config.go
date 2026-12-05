// Package config reads the gateway settings from the environment.
package config

import (
	"errors"
	"fmt"
	"net/url"
	"regexp"
	"strconv"
	"strings"
	"time"
)

// HBAR is the asset ID x402 uses for the native coin; any other asset is a
// token ID.
const HBAR = "0.0.0"

// DefaultAddr is where the gateway listens when PROVIDER_GATEWAY_ADDR is not
// set.
const DefaultAddr = "127.0.0.1:8083"

// maxValidSeconds is the longest a Hedera transaction can stay valid.
const maxValidSeconds = 180

// entityID has no leading zeros: IDs are compared as strings with what the
// Mirror Node prints.
var entityID = regexp.MustCompile(`^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$`)

// IsEntityID reports whether s is an account or token ID in canonical form.
func IsEntityID(s string) bool {
	return entityID.MatchString(s)
}

type Config struct {
	Addr string
	// PublicURL is the address callers use; it goes into the 402 as the
	// resource URL.
	PublicURL string
	// UpstreamURL ends in /v1 or the provider's equivalent.
	UpstreamURL string
	// UpstreamKey is sent to the upstream as a bearer token when not empty.
	UpstreamKey string
	PricesFile  string

	Network string
	Asset   string
	PayTo   string
	// FeePayer is read from the facilitator's /supported when empty.
	FeePayer          string
	FacilitatorURL    string
	MirrorURL         string
	MaxTimeoutSeconds int

	MaxBodyBytes int64
	// MaxInFlight caps the paid requests in progress at once.
	MaxInFlight     int
	UpstreamTimeout time.Duration
	ConfirmTimeout  time.Duration
	ModelsRefresh   time.Duration

	// AccountKey is the private key of PayTo. Receipts are posted only when
	// it is set; never log it.
	AccountKey string
	// ProviderName is the ENS name receipts carry as their provider.
	ProviderName string
	// ReceiptTopic is the HCS topic receipts are posted to.
	ReceiptTopic string
	// ReceiptsDir is where an earlier version kept the receipts that were
	// not on the topic yet; they are imported into the database at start.
	ReceiptsDir string
	DatabaseURL string
}

// providerName is the shared schema's agent name: lowercase ENS labels
// ending in .eth.
var providerName = regexp.MustCompile(`^([a-z0-9]([a-z0-9-]*[a-z0-9])?\.)+eth$`)

// receiptNetworks are the networks the Hedera SDK has node lists for.
var receiptNetworks = map[string]bool{"hedera:testnet": true, "hedera:mainnet": true, "hedera:previewnet": true}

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
		Addr:           get("PROVIDER_GATEWAY_ADDR", DefaultAddr),
		UpstreamURL:    strings.TrimRight(get("PROVIDER_GATEWAY_UPSTREAM_URL", ""), "/"),
		UpstreamKey:    get("PROVIDER_GATEWAY_UPSTREAM_KEY", ""),
		PricesFile:     get("PROVIDER_GATEWAY_PRICES_FILE", "prices.json"),
		Network:        get("PROVIDER_GATEWAY_NETWORK", "hedera:testnet"),
		Asset:          get("PROVIDER_GATEWAY_ASSET", HBAR),
		PayTo:          get("PROVIDER_GATEWAY_PAY_TO", ""),
		FeePayer:       get("PROVIDER_GATEWAY_FEE_PAYER", ""),
		FacilitatorURL: strings.TrimRight(get("PROVIDER_GATEWAY_FACILITATOR_URL", "https://api.testnet.blocky402.com"), "/"),
		MirrorURL:      strings.TrimRight(get("PROVIDER_GATEWAY_MIRROR_URL", "https://testnet.mirrornode.hedera.com"), "/"),
		AccountKey:     get("PROVIDER_GATEWAY_ACCOUNT_KEY", ""),
		ProviderName:   get("PROVIDER_GATEWAY_PROVIDER_NAME", ""),
		ReceiptTopic:   get("PROVIDER_GATEWAY_RECEIPT_TOPIC", ""),
		ReceiptsDir:    get("PROVIDER_GATEWAY_RECEIPTS_DIR", "receipts"),
		DatabaseURL:    get("PROVIDER_GATEWAY_DB_URL", ""),
	}
	cfg.PublicURL = strings.TrimRight(get("PROVIDER_GATEWAY_PUBLIC_URL", "http://"+cfg.Addr), "/")

	for _, u := range []struct{ key, value string }{
		{"PROVIDER_GATEWAY_PUBLIC_URL", cfg.PublicURL},
		{"PROVIDER_GATEWAY_UPSTREAM_URL", cfg.UpstreamURL},
		{"PROVIDER_GATEWAY_FACILITATOR_URL", cfg.FacilitatorURL},
		{"PROVIDER_GATEWAY_MIRROR_URL", cfg.MirrorURL},
	} {
		if err := checkURL(u.value); err != nil {
			errs = append(errs, fmt.Errorf("%s: %w", u.key, err))
		}
	}

	if !entityID.MatchString(cfg.PayTo) || cfg.PayTo == HBAR {
		errs = append(errs, errors.New("PROVIDER_GATEWAY_PAY_TO must be an account ID like 0.0.1234"))
	}
	if !entityID.MatchString(cfg.Asset) {
		errs = append(errs, errors.New("PROVIDER_GATEWAY_ASSET must be 0.0.0 for HBAR or a token ID like 0.0.1234"))
	}
	if cfg.FeePayer != "" && !entityID.MatchString(cfg.FeePayer) {
		errs = append(errs, errors.New("PROVIDER_GATEWAY_FEE_PAYER must be an account ID like 0.0.1234"))
	}
	if cfg.FeePayer != "" && cfg.FeePayer == cfg.PayTo {
		errs = append(errs, errors.New("PROVIDER_GATEWAY_PAY_TO must not be the fee payer: its credit would be the price less the fee and no payment would confirm"))
	}
	if !strings.HasPrefix(cfg.Network, "hedera:") {
		errs = append(errs, errors.New("PROVIDER_GATEWAY_NETWORK must look like hedera:testnet"))
	}

	// Receipts are on when the key is set; the rest is then required.
	if cfg.AccountKey != "" {
		if len(cfg.ProviderName) > 80 || !providerName.MatchString(cfg.ProviderName) {
			errs = append(errs, errors.New("PROVIDER_GATEWAY_PROVIDER_NAME must be a lowercase ENS name ending in .eth when PROVIDER_GATEWAY_ACCOUNT_KEY is set"))
		}
		if !entityID.MatchString(cfg.ReceiptTopic) || cfg.ReceiptTopic == HBAR {
			errs = append(errs, errors.New("PROVIDER_GATEWAY_RECEIPT_TOPIC must be a topic ID like 0.0.1234 when PROVIDER_GATEWAY_ACCOUNT_KEY is set"))
		}
		if !receiptNetworks[cfg.Network] {
			errs = append(errs, errors.New("PROVIDER_GATEWAY_NETWORK must be hedera:testnet, hedera:mainnet or hedera:previewnet when PROVIDER_GATEWAY_ACCOUNT_KEY is set"))
		}
		if !isDatabaseURL(cfg.DatabaseURL) {
			errs = append(errs, errors.New("PROVIDER_GATEWAY_DB_URL must be a postgres:// URL with a host when PROVIDER_GATEWAY_ACCOUNT_KEY is set"))
		}
	}

	seconds, err := parseInt(get("PROVIDER_GATEWAY_MAX_TIMEOUT_SECONDS", "180"), 1, maxValidSeconds)
	if err != nil {
		errs = append(errs, fmt.Errorf("PROVIDER_GATEWAY_MAX_TIMEOUT_SECONDS: %w", err))
	}
	cfg.MaxTimeoutSeconds = int(seconds)
	cfg.MaxBodyBytes, err = parseInt(get("PROVIDER_GATEWAY_MAX_BODY_BYTES", "1048576"), 1024, 16<<20)
	if err != nil {
		errs = append(errs, fmt.Errorf("PROVIDER_GATEWAY_MAX_BODY_BYTES: %w", err))
	}

	inFlight, err := parseInt(get("PROVIDER_GATEWAY_MAX_IN_FLIGHT", "16"), 1, 10000)
	if err != nil {
		errs = append(errs, fmt.Errorf("PROVIDER_GATEWAY_MAX_IN_FLIGHT: %w", err))
	}
	cfg.MaxInFlight = int(inFlight)

	// The payment must still be valid when the upstream has answered, so the
	// upstream cannot be given longer than a transaction lives.
	cfg.UpstreamTimeout, err = parseDuration(get("PROVIDER_GATEWAY_UPSTREAM_TIMEOUT", "75s"), maxValidSeconds*time.Second)
	if err != nil {
		errs = append(errs, fmt.Errorf("PROVIDER_GATEWAY_UPSTREAM_TIMEOUT: %w", err))
	}
	cfg.ConfirmTimeout, err = parseDuration(get("PROVIDER_GATEWAY_CONFIRM_TIMEOUT", "30s"), 5*time.Minute)
	if err != nil {
		errs = append(errs, fmt.Errorf("PROVIDER_GATEWAY_CONFIRM_TIMEOUT: %w", err))
	}
	cfg.ModelsRefresh, err = parseDuration(get("PROVIDER_GATEWAY_MODELS_REFRESH", "5m"), 24*time.Hour)
	if err != nil {
		errs = append(errs, fmt.Errorf("PROVIDER_GATEWAY_MODELS_REFRESH: %w", err))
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

func isDatabaseURL(s string) bool {
	u, err := url.Parse(s)
	return err == nil && (u.Scheme == "postgres" || u.Scheme == "postgresql") && u.Host != ""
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
