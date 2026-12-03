// Command vendor-gateway is the internal upstream that serves vendor models
// (Anthropic) to the provider node over an OpenAI-compatible endpoint.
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

	"github.com/anthropics/anthropic-sdk-go/v2/option"

	"github.com/zelenevn/probono/backend/vendor-gateway/internal/config"
	"github.com/zelenevn/probono/backend/vendor-gateway/internal/server"
	"github.com/zelenevn/probono/backend/vendor-gateway/internal/upstream/anthropic"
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

	srv := &http.Server{
		Addr:              cfg.Addr,
		Handler:           newHandler(cfg, log),
		ReadHeaderTimeout: 10 * time.Second,
		ReadTimeout:       30 * time.Second,
		WriteTimeout:      cfg.Timeout + 30*time.Second,
		IdleTimeout:       2 * time.Minute,
	}

	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()

	errc := make(chan error, 1)
	go func() {
		log.Info("listening", "addr", cfg.Addr, "models", cfg.Models, "effort", cfg.Effort)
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

func newHandler(cfg config.Config, log *slog.Logger, opts ...option.RequestOption) http.Handler {
	client := anthropic.New(cfg.AnthropicKey, cfg.Effort, opts...)
	return server.New(server.Config{
		Secret:       cfg.Secret,
		Models:       cfg.Models,
		MaxTokens:    cfg.MaxTokens,
		MaxBodyBytes: cfg.MaxBodyBytes,
		Timeout:      cfg.Timeout,
	}, client, log).Handler()
}
