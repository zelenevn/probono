// Command provider-gateway sells a provider's model over an OpenAI-compatible
// endpoint behind x402: 402 with the price, then verify, run the model,
// settle, confirm on the Mirror Node and answer.
package main

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"os"
	"os/signal"
	"syscall"
	"time"

	"github.com/zelenevn/probono/backend/provider-gateway/internal/config"
	"github.com/zelenevn/probono/backend/provider-gateway/internal/mirror"
	"github.com/zelenevn/probono/backend/provider-gateway/internal/pricing"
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
)

func main() {
	log := slog.New(slog.NewJSONHandler(os.Stdout, nil))
	if err := run(log); err != nil {
		log.Error("provider gateway stopped", "err", err)
		os.Exit(1)
	}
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
	// A paid request runs the upstream call, a settle and the Mirror Node
	// wait before the first byte is written.
	paid := cfg.UpstreamTimeout + 2*facilitatorTimeout + cfg.ConfirmTimeout
	srv := &http.Server{
		Addr:              cfg.Addr,
		Handler:           handler,
		ReadHeaderTimeout: 10 * time.Second,
		ReadTimeout:       30 * time.Second,
		WriteTimeout:      paid + 30*time.Second,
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

	facilitator := x402.NewFacilitator(cfg.FacilitatorURL, &http.Client{Timeout: facilitatorTimeout})
	feePayer := cfg.FeePayer
	if feePayer == "" {
		startCtx, cancel := context.WithTimeout(ctx, startupTimeout)
		defer cancel()
		feePayer, err = facilitator.FeePayer(startCtx, cfg.Network)
		if err != nil {
			return nil, fmt.Errorf("facilitator fee payer: %w", err)
		}
		log.Info("fee payer read from the facilitator", "fee_payer", feePayer)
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
	},
		prices,
		facilitator,
		mirror.New(cfg.MirrorURL, &http.Client{Timeout: mirrorTimeout}),
		// No client timeout: the server bounds each upstream call by context.
		upstream.New(cfg.UpstreamURL, cfg.UpstreamKey, &http.Client{}),
		log,
	)
	return s.Handler(), nil
}
