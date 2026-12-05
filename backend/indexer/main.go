// Command indexer copies the grants on the request feed, the transfers of
// their accounts and the receipt log from the Hedera Mirror Node into
// Postgres, matches each payment out of a grant's account to its receipt and
// serves them over a read-only HTTP API.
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
	"strings"
	"syscall"
	"time"

	"github.com/zelenevn/probono/backend/indexer/internal/config"
	"github.com/zelenevn/probono/backend/indexer/internal/mirror"
	"github.com/zelenevn/probono/backend/indexer/internal/poller"
	"github.com/zelenevn/probono/backend/indexer/internal/server"
	"github.com/zelenevn/probono/backend/indexer/internal/store"
)

const (
	mirrorTimeout   = 10 * time.Second
	startupTimeout  = 20 * time.Second
	shutdownTimeout = 10 * time.Second
	// mirrorLag is how far the Mirror Node may trail consensus, or one of its
	// clusters trail another. A payment is called unmatched only once the
	// receipt log has been read this long after its receipt window closed,
	// a transfer cursor moves to the end of an empty search window only once
	// that end is this far in the past, and a grant.request whose account
	// the Mirror Node does not show, or shows no creation record of, is
	// refused only once it is this old.
	mirrorLag = 30 * time.Second
	// feedLookups is how many grant accounts one pass asks the Mirror Node
	// about, at most two requests each. Anyone can post on the request feed;
	// past this many new requests, the rest wait for the next pass.
	feedLookups = 100
)

// retiredSettings are settings the indexer no longer reads. A deployment may
// still set them: it starts all the same, and the log says so.
var retiredSettings = []string{
	// Payments are read from the grants' own accounts.
	"INDEXER_ESCROW_ACCOUNT",
}

// warnRetired logs a warning for each retired setting that getenv shows set.
func warnRetired(log *slog.Logger, getenv func(string) string) {
	for _, key := range retiredSettings {
		if strings.TrimSpace(getenv(key)) != "" {
			log.Warn("setting no longer read", "setting", key)
		}
	}
}

// noRedirect makes a client return a redirect instead of following it: the
// Mirror Node client has no reason to talk to a host the config does not
// name.
func noRedirect(*http.Request, []*http.Request) error {
	return http.ErrUseLastResponse
}

func main() {
	if len(os.Args) == 2 && os.Args[1] == "healthcheck" {
		if err := healthcheck(os.Getenv("INDEXER_ADDR")); err != nil {
			fmt.Fprintln(os.Stderr, "healthcheck:", err)
			os.Exit(1)
		}
		return
	}
	log := slog.New(slog.NewJSONHandler(os.Stdout, nil))
	if err := run(log); err != nil {
		log.Error("indexer stopped", "err", err)
		os.Exit(1)
	}
}

// healthcheck asks the indexer listening on addr for /healthz. The image has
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
	warnRetired(log, os.Getenv)
	cfg, err := config.Load(os.Getenv)
	if err != nil {
		return err
	}

	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()

	startCtx, cancel := context.WithTimeout(ctx, startupTimeout)
	db, err := store.Open(startCtx, cfg.DatabaseURL)
	cancel()
	if err != nil {
		return err
	}
	defer db.Close()
	if applied := db.Applied(); len(applied) > 0 {
		log.Info("migrations applied", "files", applied)
	}

	poll := poller.New(
		mirror.New(cfg.MirrorURL, &http.Client{Timeout: mirrorTimeout, CheckRedirect: noRedirect}, mirrorLag),
		db,
		poller.Config{
			Asset:    cfg.Asset,
			Topic:    cfg.ReceiptTopic,
			Feed:     cfg.RequestFeed,
			Operator: cfg.Operator,
			Lookups:  feedLookups,
			Lag:      mirrorLag,
			Interval: cfg.PollInterval,
		},
		log,
	)
	polled := make(chan struct{})
	go func() {
		defer close(polled)
		poll.Run(ctx)
	}()

	api := server.New(server.Config{
		Asset:         cfg.Asset,
		Symbol:        cfg.Symbol,
		Decimals:      cfg.Decimals,
		ReceiptTopic:  cfg.ReceiptTopic,
		ReceiptWindow: cfg.ReceiptWindow,
		MirrorLag:     mirrorLag,
		RequestFeed:   cfg.RequestFeed,
		Operator:      cfg.Operator,
		Facilitator:   cfg.Facilitator,
		CORSOrigins:   cfg.CORSOrigins,
	}, db, poll.IndexedAt, log)
	srv := &http.Server{
		Addr:              cfg.Addr,
		Handler:           api.Handler(),
		ReadHeaderTimeout: 10 * time.Second,
		ReadTimeout:       30 * time.Second,
		WriteTimeout:      30 * time.Second,
		IdleTimeout:       2 * time.Minute,
	}

	errc := make(chan error, 1)
	go func() {
		log.Info("listening", "addr", cfg.Addr, "mirror", cfg.MirrorURL, "asset", cfg.Asset,
			"receipt_topic", cfg.ReceiptTopic, "receipt_window", cfg.ReceiptWindow.String(),
			"request_feed", cfg.RequestFeed, "operator", cfg.Operator, "facilitator", cfg.Facilitator,
			"poll_interval", cfg.PollInterval.String())
		errc <- srv.ListenAndServe()
	}()

	select {
	case err := <-errc:
		return err
	case <-ctx.Done():
	}

	log.Info("shutting down")
	shutdownCtx, cancel := context.WithTimeout(context.Background(), shutdownTimeout)
	defer cancel()
	if err := srv.Shutdown(shutdownCtx); err != nil {
		return err
	}
	if err := <-errc; !errors.Is(err, http.ErrServerClosed) {
		return err
	}
	// The poller stops with ctx; wait for it so the pool closes under no one.
	<-polled
	return nil
}
