// Command provider-gateway sells a provider's model over an OpenAI-compatible
// endpoint behind x402, with durable recovery for paid completions.
package main

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"net"
	"net/http"
	"os"
	"os/signal"
	"path/filepath"
	"syscall"
	"time"

	"github.com/zelenevn/probono/backend/provider-gateway/internal/config"
	"github.com/zelenevn/probono/backend/provider-gateway/internal/hcs"
	"github.com/zelenevn/probono/backend/provider-gateway/internal/mirror"
	"github.com/zelenevn/probono/backend/provider-gateway/internal/pricing"
	"github.com/zelenevn/probono/backend/provider-gateway/internal/receipt"
	"github.com/zelenevn/probono/backend/provider-gateway/internal/server"
	"github.com/zelenevn/probono/backend/provider-gateway/internal/upstream"
	"github.com/zelenevn/probono/backend/provider-gateway/internal/x402"
)

// Timeouts for one call to the facilitator and one poll of the Mirror Node.
// The upstream call is bounded by cfg.UpstreamTimeout instead.
const (
	facilitatorTimeout = 30 * time.Second
	mirrorTimeout      = 10 * time.Second
	startupTimeout     = 20 * time.Second
	// The same bounds the server package puts on reading a request and on a
	// model list refresh, plus the time allowed for writing a paid answer.
	readTimeout    = 30 * time.Second
	modelsTimeout  = 10 * time.Second
	writeAllowance = 60 * time.Second
)

// noRedirect makes a client return a redirect instead of following it. The
// facilitator client posts the payment, and neither it nor the Mirror Node
// client has a reason to talk to a host the config does not name.
func noRedirect(*http.Request, []*http.Request) error {
	return http.ErrUseLastResponse
}

func main() {
	if len(os.Args) == 2 && os.Args[1] == "healthcheck" {
		if err := healthcheck(os.Getenv("PROVIDER_GATEWAY_ADDR")); err != nil {
			fmt.Fprintln(os.Stderr, "healthcheck:", err)
			os.Exit(1)
		}
		return
	}
	log := slog.New(slog.NewJSONHandler(os.Stdout, nil))
	if err := run(log); err != nil {
		log.Error("provider gateway stopped", "err", err)
		os.Exit(1)
	}
}

// healthcheck asks the gateway listening on addr for /healthz. The image has
// no shell or curl, so its HEALTHCHECK runs the binary itself. An address
// that listens on every interface is asked on the loopback.
func healthcheck(addr string) error {
	if addr == "" {
		addr = config.DefaultAddr
	}
	host, port, err := net.SplitHostPort(addr)
	if err != nil {
		return err
	}
	if ip := net.ParseIP(host); host == "" || (ip != nil && ip.IsUnspecified()) {
		host = "127.0.0.1"
	}
	client := &http.Client{Timeout: 3 * time.Second, CheckRedirect: noRedirect}
	resp, err := client.Get("http://" + net.JoinHostPort(host, port) + "/healthz")
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return fmt.Errorf("HTTP %d", resp.StatusCode)
	}
	return nil
}

func run(log *slog.Logger) error {
	cfg, err := config.Load(os.Getenv)
	if err != nil {
		return err
	}

	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()

	handler, err := newHandler(ctx, cfg, log)
	if err != nil {
		return err
	}
	// WriteTimeout runs from the end of the request headers. Before the first
	// byte is written a paid request reads its body, may wait for the model
	// list, and runs verify, settle, the Mirror Node
	// wait and the upstream call. The last term is for writing the answer: a payment has been taken
	// by then, so a slow reader is given time.
	paid := readTimeout + modelsTimeout + cfg.UpstreamTimeout + 2*facilitatorTimeout + cfg.ConfirmTimeout + writeAllowance
	srv := &http.Server{
		Addr:              cfg.Addr,
		Handler:           handler,
		ReadHeaderTimeout: 10 * time.Second,
		ReadTimeout:       readTimeout,
		WriteTimeout:      paid,
		IdleTimeout:       2 * time.Minute,
	}

	errc := make(chan error, 1)
	go func() {
		log.Info("listening", "addr", cfg.Addr, "public_url", cfg.PublicURL, "upstream", cfg.UpstreamURL,
			"network", cfg.Network, "asset", cfg.Asset, "pay_to", cfg.PayTo)
		errc <- srv.ListenAndServe()
	}()

	select {
	case err := <-errc:
		return err
	case <-ctx.Done():
	}

	log.Info("shutting down")
	shutdownCtx, cancel := context.WithTimeout(context.Background(), paid)
	defer cancel()
	if err := srv.Shutdown(shutdownCtx); err != nil {
		return err
	}
	if err := <-errc; !errors.Is(err, http.ErrServerClosed) {
		return err
	}
	return nil
}

// newHandler loads the prices, asks the facilitator for its fee payer unless
// the config names one, and wires the real clients into the server.
func newHandler(ctx context.Context, cfg config.Config, log *slog.Logger) (http.Handler, error) {
	prices, err := pricing.Load(cfg.PricesFile)
	if err != nil {
		return nil, fmt.Errorf("prices: %w", err)
	}

	facilitator := x402.NewFacilitator(cfg.FacilitatorURL, &http.Client{Timeout: facilitatorTimeout, CheckRedirect: noRedirect})
	feePayer := cfg.FeePayer
	if feePayer == "" {
		startCtx, cancel := context.WithTimeout(ctx, startupTimeout)
		defer cancel()
		feePayer, err = facilitator.FeePayer(startCtx, cfg.Network)
		if err != nil {
			return nil, fmt.Errorf("facilitator fee payer: %w", err)
		}
		// The same checks the config makes on a fee payer it is given.
		if !config.IsEntityID(feePayer) {
			return nil, errors.New("facilitator fee payer: /supported names a fee payer that is not an account ID")
		}
		if feePayer == cfg.PayTo {
			return nil, errors.New("PROVIDER_GATEWAY_PAY_TO must not be the facilitator's fee payer: its credit would be the price less the fee and no payment would confirm")
		}
		log.Info("fee payer read from the facilitator", "fee_payer", feePayer)
	}

	receipts, err := newReceipts(ctx, cfg, log)
	if err != nil {
		return nil, err
	}

	s := server.New(server.Config{
		Network:           cfg.Network,
		Asset:             cfg.Asset,
		PayTo:             cfg.PayTo,
		FeePayer:          feePayer,
		PublicURL:         cfg.PublicURL,
		MaxTimeoutSeconds: cfg.MaxTimeoutSeconds,
		MaxBodyBytes:      cfg.MaxBodyBytes,
		UpstreamTimeout:   cfg.UpstreamTimeout,
		ConfirmTimeout:    cfg.ConfirmTimeout,
		ModelsRefresh:     cfg.ModelsRefresh,
		MaxInFlight:       cfg.MaxInFlight,
	},
		prices,
		facilitator,
		mirror.New(cfg.MirrorURL, &http.Client{Timeout: mirrorTimeout, CheckRedirect: noRedirect}),
		// No client timeout: the server bounds each upstream call by context.
		upstream.New(cfg.UpstreamURL, cfg.UpstreamKey, &http.Client{}),
		log,
	)
	if receipts != nil {
		s.PostReceipts(receipts)
	}
	if _, err := s.StartCompletions(ctx, filepath.Join(cfg.ReceiptsDir, "completions.db")); err != nil {
		return nil, err
	}
	return s.Handler(), nil
}

// newReceipts starts the receipt outbox when the config holds the provider's
// key, and returns nil when it does not. The outbox posts until ctx ends;
// what is not posted by then stays on disk for the next run.
func newReceipts(ctx context.Context, cfg config.Config, log *slog.Logger) (server.Receipts, error) {
	if cfg.AccountKey == "" {
		log.Info("receipts are off: PROVIDER_GATEWAY_ACCOUNT_KEY is not set")
		return nil, nil
	}
	startCtx, cancel := context.WithTimeout(ctx, startupTimeout)
	defer cancel()
	ledger, err := hcs.New(startCtx, hcs.Options{
		Network:   cfg.Network,
		Account:   cfg.PayTo,
		Key:       cfg.AccountKey,
		Topic:     cfg.ReceiptTopic,
		MirrorURL: cfg.MirrorURL,
		HTTP:      &http.Client{Timeout: mirrorTimeout, CheckRedirect: noRedirect},
	})
	if err != nil {
		return nil, fmt.Errorf("receipts: %w", err)
	}
	outbox, err := receipt.Open(cfg.ReceiptsDir, ledger, log)
	if err != nil {
		ledger.Close()
		return nil, err
	}
	log.Info("receipts are on", "provider", cfg.ProviderName, "account", cfg.PayTo, "topic", cfg.ReceiptTopic,
		"dir", cfg.ReceiptsDir, "pending", outbox.Pending())
	go func() {
		outbox.Run(ctx)
		ledger.Close()
	}()
	return receipt.Recorder{Provider: cfg.ProviderName, Outbox: outbox}, nil
}
