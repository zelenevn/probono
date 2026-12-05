// Command auditor re-runs grant-funded inference calls on a reference copy
// of the model, posts audit.result to the receipt log from its own Hedera
// account, keeps a public score per provider and delists a provider whose
// score falls below the threshold.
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
	"strings"
	"sync"
	"syscall"
	"time"

	"github.com/zelenevn/probono/backend/auditor/internal/audit"
	"github.com/zelenevn/probono/backend/auditor/internal/compare"
	"github.com/zelenevn/probono/backend/auditor/internal/config"
	"github.com/zelenevn/probono/backend/auditor/internal/delist"
	"github.com/zelenevn/probono/backend/auditor/internal/hcs"
	"github.com/zelenevn/probono/backend/auditor/internal/indexer"
	"github.com/zelenevn/probono/backend/auditor/internal/outbox"
	"github.com/zelenevn/probono/backend/auditor/internal/reference"
	"github.com/zelenevn/probono/backend/auditor/internal/registry"
	"github.com/zelenevn/probono/backend/auditor/internal/server"
	"github.com/zelenevn/probono/backend/auditor/internal/service"
	"github.com/zelenevn/probono/packages/shared"
)

const (
	indexerTimeout = 15 * time.Second
	mirrorTimeout  = 10 * time.Second
	// The key check against the Mirror Node.
	startupTimeout = 20 * time.Second
	// Reading the whole receipt log at start.
	rebuildTimeout = 5 * time.Minute
	// POST /audits reads a body and asks the indexer once.
	readTimeout  = 30 * time.Second
	writeTimeout = readTimeout + indexerTimeout + 15*time.Second
	// How long the workers get to finish a step when the service stops.
	stopTimeout = 10 * time.Second
)

// noRedirect makes a client return a redirect instead of following it: no
// client here has a reason to talk to a host the config does not name.
func noRedirect(*http.Request, []*http.Request) error {
	return http.ErrUseLastResponse
}

func main() {
	if len(os.Args) == 2 && os.Args[1] == "healthcheck" {
		if err := healthcheck(os.Getenv("AUDITOR_ADDR")); err != nil {
			fmt.Fprintln(os.Stderr, "healthcheck:", err)
			os.Exit(1)
		}
		return
	}
	log := slog.New(slog.NewJSONHandler(os.Stdout, nil))
	if err := run(log); err != nil {
		log.Error("auditor stopped", "err", err)
		os.Exit(1)
	}
}

// healthcheck asks the auditor listening on addr for /healthz. The image has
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
	reg, err := registry.Load(cfg.RegistryFile)
	if err != nil {
		return err
	}

	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()

	mirrorHTTP := &http.Client{Timeout: mirrorTimeout, CheckRedirect: noRedirect}
	startCtx, cancel := context.WithTimeout(ctx, startupTimeout)
	ledger, err := hcs.New(startCtx, hcs.Options{
		Network:   cfg.Network,
		Account:   cfg.AccountID,
		Key:       cfg.AccountKey,
		Topic:     cfg.ReceiptTopic,
		MirrorURL: cfg.MirrorURL,
		HTTP:      mirrorHTTP,
	})
	cancel()
	if err != nil {
		return err
	}
	defer ledger.Close()

	app, err := start(ctx, cfg, reg, ledger, mirrorHTTP, log)
	if err != nil {
		return err
	}
	srv := &http.Server{
		Addr:              cfg.Addr,
		Handler:           app.handler,
		ReadHeaderTimeout: 10 * time.Second,
		ReadTimeout:       readTimeout,
		WriteTimeout:      writeTimeout,
		IdleTimeout:       2 * time.Minute,
	}

	errc := make(chan error, 1)
	go func() {
		log.Info("listening", "addr", cfg.Addr, "indexer", cfg.IndexerURL, "reference", cfg.ReferenceURL,
			"network", cfg.Network, "account", cfg.AccountID, "topic", cfg.ReceiptTopic,
			"registry", cfg.RegistryFile, "data_dir", cfg.DataDir, "names_file", cfg.NamesFile,
			"token_required", cfg.Token != "")
		errc <- srv.ListenAndServe()
	}()

	select {
	case err := <-errc:
		return err
	case <-ctx.Done():
	}

	log.Info("shutting down")
	shutdownCtx, cancel := context.WithTimeout(context.Background(), writeTimeout)
	defer cancel()
	if err := srv.Shutdown(shutdownCtx); err != nil {
		return err
	}
	if err := <-errc; !errors.Is(err, http.ErrServerClosed) {
		return err
	}
	// What is not posted or run by now stays on disk for the next start.
	app.wait(stopTimeout)
	return nil
}

// app is the running auditor behind its HTTP handler.
type app struct {
	handler http.Handler
	workers sync.WaitGroup
}

// wait gives the workers a moment to finish the step they are in after ctx
// ended.
func (a *app) wait(limit time.Duration) {
	done := make(chan struct{})
	go func() {
		a.workers.Wait()
		close(done)
	}()
	select {
	case <-done:
	case <-time.After(limit):
	}
}

// start opens the data directory, rebuilds the scores from the receipt log
// and starts the workers, which run until ctx ends. It fails, and the
// auditor does not start, when the topic cannot be read.
func start(ctx context.Context, cfg config.Config, reg *registry.Registry, ledger outbox.Ledger, mirrorHTTP *http.Client, log *slog.Logger) (*app, error) {
	if err := bindDataDir(cfg); err != nil {
		return nil, err
	}
	box, err := outbox.Open(filepath.Join(cfg.DataDir, "outbox"), ledger, log)
	if err != nil {
		return nil, err
	}
	audits, err := audit.Open(filepath.Join(cfg.DataDir, "audits"))
	if err != nil {
		return nil, err
	}

	rebuildCtx, cancel := context.WithTimeout(ctx, rebuildTimeout)
	read, err := shared.ReadTopic(rebuildCtx, shared.ReadOptions{
		TopicID:       cfg.ReceiptTopic,
		FromSequence:  1,
		MirrorNodeURL: cfg.MirrorURL,
		HTTPClient:    mirrorHTTP,
	})
	cancel()
	if err != nil {
		return nil, fmt.Errorf("the receipt log %s could not be read, so the scores cannot be rebuilt: %w", cfg.ReceiptTopic, err)
	}

	var delisters []delist.Delister
	if cfg.NamesFile != "" {
		delisters = append(delisters, &delist.NamesFile{Path: cfg.NamesFile})
	}
	delisting := delist.NewRunner(delisters, log, 2*time.Second, time.Minute)

	svc, err := service.New(service.Options{
		Account:  cfg.AccountID,
		Topic:    cfg.ReceiptTopic,
		Registry: reg,
		Payments: indexer.New(cfg.IndexerURL, &http.Client{Timeout: indexerTimeout, CheckRedirect: noRedirect}),
		// No client timeout: the service bounds each reference call by context.
		Reference:        reference.New(cfg.ReferenceURL, cfg.ReferenceKey, &http.Client{CheckRedirect: noRedirect}),
		ReferenceTimeout: cfg.ReferenceTimeout,
		Metric:           compare.Words{},
		Outbox:           box,
		Audits:           audits,
		Delisting:        delisting,
		Log:              log,
	}, read.Messages)
	if err != nil {
		return nil, err
	}

	a := &app{handler: server.New(svc, cfg.Token, log).Handler()}
	for _, work := range []func(context.Context){box.Run, svc.Run, delisting.Run} {
		a.workers.Go(func() { work(ctx) })
	}
	return a, nil
}

// bindDataDir ties the data directory to the account and the topic it was
// first used with. The outbox remembers what it posted; counted against
// another topic or account, those messages would give scores no reader of
// the topic could reproduce.
func bindDataDir(cfg config.Config) error {
	if err := os.MkdirAll(cfg.DataDir, 0o700); err != nil {
		return fmt.Errorf("AUDITOR_DATA_DIR: %w", err)
	}
	path := filepath.Join(cfg.DataDir, "binding")
	want := cfg.Network + " " + cfg.AccountID + " " + cfg.ReceiptTopic
	raw, err := os.ReadFile(path)
	switch {
	case errors.Is(err, os.ErrNotExist):
		if err := outbox.WriteFile(path, []byte(want+"\n"), 0o600); err != nil {
			return fmt.Errorf("AUDITOR_DATA_DIR is not writable: %w", err)
		}
		return nil
	case err != nil:
		return fmt.Errorf("AUDITOR_DATA_DIR: %w", err)
	}
	if got := strings.TrimSpace(string(raw)); got != want {
		return fmt.Errorf("AUDITOR_DATA_DIR %s belongs to %q, the config says %q: give the new network, account or topic a data directory of its own", cfg.DataDir, got, want)
	}
	return nil
}
