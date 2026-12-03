// Command vendor-gateway is the internal upstream that serves vendor models
// (Anthropic, OpenAI) to the provider node over an OpenAI-compatible endpoint.
package main

import (
	"context"
	"errors"
	"log/slog"
	"net/http"
	"os"
	"os/signal"
	"syscall"
	"time"

	anthropicoption "github.com/anthropics/anthropic-sdk-go/v2/option"
	openaioption "github.com/openai/openai-go/v3/option"

	"github.com/zelenevn/probono/backend/vendor-gateway/internal/config"
	"github.com/zelenevn/probono/backend/vendor-gateway/internal/server"
	"github.com/zelenevn/probono/backend/vendor-gateway/internal/upstream"
	"github.com/zelenevn/probono/backend/vendor-gateway/internal/upstream/anthropic"
	"github.com/zelenevn/probono/backend/vendor-gateway/internal/upstream/openai"
)

func main() {
	log := slog.New(slog.NewJSONHandler(os.Stdout, nil))
	if err := run(log); err != nil {
		log.Error("vendor gateway stopped", "err", err)
		os.Exit(1)
	}
}

func run(log *slog.Logger) error {
	cfg, err := config.Load(os.Getenv)
	if err != nil {
		return err
	}

	handler, err := newHandler(cfg, log, vendorOptions{})
	if err != nil {
		return err
	}
	srv := &http.Server{
		Addr:              cfg.Addr,
		Handler:           handler,
		ReadHeaderTimeout: 10 * time.Second,
		ReadTimeout:       30 * time.Second,
		WriteTimeout:      cfg.Timeout + 30*time.Second,
		IdleTimeout:       2 * time.Minute,
	}

	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()

	errc := make(chan error, 1)
	go func() {
		log.Info("listening", "addr", cfg.Addr, "models", cfg.Models,
			"anthropic_effort", cfg.AnthropicEffort, "openai_effort", cfg.OpenAIEffort)
		errc <- srv.ListenAndServe()
	}()

	select {
	case err := <-errc:
		return err
	case <-ctx.Done():
	}

	log.Info("shutting down")
	shutdownCtx, cancel := context.WithTimeout(context.Background(), cfg.Timeout)
	defer cancel()
	if err := srv.Shutdown(shutdownCtx); err != nil {
		return err
	}
	if err := <-errc; !errors.Is(err, http.ErrServerClosed) {
		return err
	}
	return nil
}

// vendorOptions lets tests point the vendor clients at fake servers.
type vendorOptions struct {
	anthropic []anthropicoption.RequestOption
	openai    []openaioption.RequestOption
}

// newHandler builds a client only for the vendors that cfg.Models uses.
func newHandler(cfg config.Config, log *slog.Logger, opts vendorOptions) (http.Handler, error) {
	upstreams := make(map[string]upstream.Client)
	if cfg.Uses(config.Anthropic) {
		upstreams[config.Anthropic] = anthropic.New(cfg.AnthropicKey, cfg.AnthropicEffort, opts.anthropic...)
	}
	if cfg.Uses(config.OpenAI) {
		effort := cfg.OpenAIEffort
		if effort == config.OmitEffort {
			effort = ""
		}
		upstreams[config.OpenAI] = openai.New(cfg.OpenAIKey, effort, opts.openai...)
	}

	routes := make(map[string]server.Route, len(cfg.Models))
	for name, m := range cfg.Models {
		routes[name] = server.Route{Vendor: m.Vendor, Model: m.ID}
	}
	s, err := server.New(server.Config{
		Secret:       cfg.Secret,
		Models:       routes,
		MaxTokens:    cfg.MaxTokens,
		MaxBodyBytes: cfg.MaxBodyBytes,
		Timeout:      cfg.Timeout,
	}, upstreams, log)
	if err != nil {
		return nil, err
	}
	return s.Handler(), nil
}
