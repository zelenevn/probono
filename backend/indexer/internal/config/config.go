// Package config reads the indexer settings from the environment.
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

// HBAR is the ID x402 uses for the native coin. It names no account or
// topic, and grants are not read in it (see Config.Asset).
const HBAR = "0.0.0"

// DefaultAddr is where the indexer listens when INDEXER_ADDR is not set.
const DefaultAddr = "127.0.0.1:8084"

// usdcTestnet is the settlement token on testnet, receiptLog the shared
// receipt log, requestFeed the request feed and facilitator the account the
// x402 facilitator pays fees from (packages/shared/config/probono.json).
const (
	usdcTestnet = "0.0.429274"
	receiptLog  = "0.0.11726414"
	requestFeed = "0.0.11726411"
	facilitator = "0.0.7162784"
)

// knownAssets are the assets whose symbol and decimals need no setting.
var knownAssets = map[string]struct {
	symbol   string
	decimals int
}{
	usdcTestnet: {"USDC", 6},
}

// entityID has no leading zeros: IDs are compared as strings with what the
// Mirror Node prints.
var entityID = regexp.MustCompile(`^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$`)

var assetSymbol = regexp.MustCompile(`^[A-Za-z0-9]{1,16}$`)

type Config struct {
	Addr string
	// DatabaseURL is a postgres:// URL. It holds the password; never log it.
	DatabaseURL string
	MirrorURL   string

	// Asset is the token the grants' accounts are read in: grants settle in
	// a token, USDC, as the policy signer reads them. Never HBAR: in HBAR
	// every transfer also moves its fee, out of the fee payer and into the
	// node and fee accounts, so no transfer would move the price to the
	// payee alone, as a payment must. Symbol and Decimals describe it in the
	// API.
	Asset    string
	Symbol   string
	Decimals int

	PollInterval time.Duration

	// ReceiptTopic is the HCS topic providers post usage.receipt to.
	ReceiptTopic string
	// ReceiptWindow is how long after its payment a receipt still counts. A
	// payment with no receipt by then is unmatched.
	ReceiptWindow time.Duration

	// RequestFeed is the HCS topic labs post grant.request to.
	RequestFeed string
	// Operator is the policy signer's operator account: only accounts it
	// created are grant accounts, and only its grant.closed closes a grant.
	Operator string
	// Facilitator is the account that pays the fee of an x402 payment: a
	// debit of a grant's account is a payment only when it paid the fee.
	Facilitator string

	// CORSOrigins are the origins a browser may read the API from; a single
	// "*" allows any.
	CORSOrigins []string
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
		Addr:         get("INDEXER_ADDR", DefaultAddr),
		DatabaseURL:  get("INDEXER_DATABASE_URL", ""),
		MirrorURL:    strings.TrimRight(get("INDEXER_MIRROR_URL", "https://testnet.mirrornode.hedera.com"), "/"),
		Asset:        get("INDEXER_ASSET", usdcTestnet),
		ReceiptTopic: get("INDEXER_RECEIPT_TOPIC", receiptLog),
		RequestFeed:  get("INDEXER_REQUEST_FEED", requestFeed),
		Operator:     get("INDEXER_OPERATOR_ACCOUNT", ""),
		Facilitator:  get("INDEXER_FACILITATOR", facilitator),
	}

	if err := checkDatabaseURL(cfg.DatabaseURL); err != nil {
		errs = append(errs, fmt.Errorf("INDEXER_DATABASE_URL: %w", err))
	}
	if err := checkURL(cfg.MirrorURL); err != nil {
		errs = append(errs, fmt.Errorf("INDEXER_MIRROR_URL: %w", err))
	}

	switch {
	case !entityID.MatchString(cfg.Asset):
		errs = append(errs, errors.New("INDEXER_ASSET must be a token ID like 0.0.1234"))
	case cfg.Asset == HBAR:
		errs = append(errs, errors.New("INDEXER_ASSET must be a token, not 0.0.0 (HBAR): payments out of grant accounts are read in a token, "+
			"since in HBAR every transfer also moves its fee to other accounts and none would read as a payment"))
	default:
		errs = append(errs, readUnits(&cfg, get)...)
	}

	switch {
	case cfg.Operator == "":
		errs = append(errs, errors.New("INDEXER_OPERATOR_ACCOUNT must name the policy signer's operator account, like 0.0.1234"))
	case !entityID.MatchString(cfg.Operator) || cfg.Operator == HBAR:
		errs = append(errs, fmt.Errorf("INDEXER_OPERATOR_ACCOUNT: %q is not an account ID like 0.0.1234", cfg.Operator))
	}

	switch {
	case !entityID.MatchString(cfg.Facilitator) || cfg.Facilitator == HBAR:
		errs = append(errs, fmt.Errorf("INDEXER_FACILITATOR: %q is not an account ID like 0.0.1234", cfg.Facilitator))
	case cfg.Facilitator == cfg.Operator:
		// The operator pays the fee of the refunds it sends out of a grant's
		// account, so a refund to one donor would read as a payment.
		errs = append(errs, fmt.Errorf("INDEXER_FACILITATOR must not be INDEXER_OPERATOR_ACCOUNT (%s): "+
			"the operator's refunds would read as payments", cfg.Operator))
	}

	if !entityID.MatchString(cfg.ReceiptTopic) || cfg.ReceiptTopic == HBAR {
		errs = append(errs, errors.New("INDEXER_RECEIPT_TOPIC must be a topic ID like 0.0.1234"))
	}
	if !entityID.MatchString(cfg.RequestFeed) || cfg.RequestFeed == HBAR {
		errs = append(errs, errors.New("INDEXER_REQUEST_FEED must be a topic ID like 0.0.1234"))
	}

	var err error
	cfg.PollInterval, err = parseDuration(get("INDEXER_POLL_INTERVAL", "1m"), time.Hour)
	if err != nil {
		errs = append(errs, fmt.Errorf("INDEXER_POLL_INTERVAL: %w", err))
	}
	cfg.ReceiptWindow, err = parseDuration(get("INDEXER_RECEIPT_WINDOW", "5m"), 24*time.Hour)
	if err != nil {
		errs = append(errs, fmt.Errorf("INDEXER_RECEIPT_WINDOW: %w", err))
	}

	cfg.CORSOrigins, err = parseOrigins(get("INDEXER_CORS_ORIGINS", "*"))
	if err != nil {
		errs = append(errs, fmt.Errorf("INDEXER_CORS_ORIGINS: %w", err))
	}

	return cfg, errors.Join(errs...)
}

// readUnits sets the symbol and decimals the API prints the asset with:
// known for testnet USDC, required for any other token.
func readUnits(cfg *Config, get func(key, def string) string) []error {
	var errs []error
	known, isKnown := knownAssets[cfg.Asset]
	cfg.Symbol = get("INDEXER_ASSET_SYMBOL", known.symbol)
	decimals := get("INDEXER_ASSET_DECIMALS", "")
	switch {
	case decimals != "":
		n, err := parseInt(decimals, 0, 18)
		if err != nil {
			errs = append(errs, fmt.Errorf("INDEXER_ASSET_DECIMALS: %w", err))
		}
		cfg.Decimals = int(n)
	case isKnown:
		cfg.Decimals = known.decimals
	default:
		errs = append(errs, errors.New("INDEXER_ASSET_DECIMALS is required for a token other than testnet USDC"))
	}
	if !assetSymbol.MatchString(cfg.Symbol) {
		errs = append(errs, errors.New("INDEXER_ASSET_SYMBOL must be 1 to 16 letters or digits; it is required for a token other than testnet USDC"))
	}
	return errs
}

// checkDatabaseURL only looks at the shape; the driver reads the rest. The
// URL is never put in an error, because it holds the password.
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

// parseOrigins reads "*" or a comma-separated list of origins. An origin is
// compared with the browser's Origin header as a string, so it has a scheme
// and a host and nothing after them.
func parseOrigins(s string) ([]string, error) {
	if s == "*" {
		return []string{"*"}, nil
	}
	var origins []string
	for origin := range strings.SplitSeq(s, ",") {
		origin = strings.TrimSpace(origin)
		if origin == "" {
			continue
		}
		u, err := url.Parse(origin)
		if err != nil || u.Host == "" || (u.Scheme != "http" && u.Scheme != "https") || u.User != nil ||
			u.Scheme+"://"+u.Host != origin {
			return nil, fmt.Errorf("%q is not an origin like https://app.example.com", origin)
		}
		origins = append(origins, origin)
	}
	if len(origins) == 0 {
		return nil, errors.New("must be * or a comma-separated list of origins")
	}
	return origins, nil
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
