// Command auditor is the authority of the audit: it accepts reports of
// grant-funded inference calls, hands them to its workers through a queue in
// Postgres, turns their results into verdicts, posts audit.result to the
// receipt log from its own Hedera account, keeps a public score per provider
// and delists a provider whose score falls below the threshold. It never
// calls a model: that is the auditor-worker's job.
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
	"sync"
	"syscall"
	"time"

	"github.com/zelenevn/probono/backend/auditor/internal/config"
	"github.com/zelenevn/probono/backend/auditor/internal/delist"
	"github.com/zelenevn/probono/backend/auditor/internal/ens"
	"github.com/zelenevn/probono/backend/auditor/internal/hcs"
	"github.com/zelenevn/probono/backend/auditor/internal/indexer"
	"github.com/zelenevn/probono/backend/auditor/internal/outbox"
	"github.com/zelenevn/probono/backend/auditor/internal/registry"
	"github.com/zelenevn/probono/backend/auditor/internal/server"
	"github.com/zelenevn/probono/backend/auditor/internal/service"
	"github.com/zelenevn/probono/backend/auditor/internal/store"
	"github.com/zelenevn/probono/packages/shared"
)

const (
	indexerTimeout = 15 * time.Second
	mirrorTimeout  = 10 * time.Second
	ensTimeout     = 10 * time.Second
	// Connecting, migrating and the key check against the Mirror Node.
	startupTimeout = 60 * time.Second
	// Reading the whole receipt log at start.
	rebuildTimeout = 5 * time.Minute
	// POST /audits reads a body, asks the indexer once and writes one
	// transaction.
	readTimeout  = 30 * time.Second
	writeTimeout = readTimeout + indexerTimeout + 30*time.Second
	// How long the loops get to finish a step when the service stops.
	stopTimeout = 10 * time.Second
	// How often the connection that holds the auditor's lock is checked.
	lockCheck = 5 * time.Second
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
	if len(os.Args) == 2 && os.Args[1] == "migrate" {
		if err := migrate(context.Background(), os.Getenv("AUDITOR_DATABASE_URL"), log); err != nil {
			log.Error("auditor migrate failed", "err", err)
			os.Exit(1)
		}
		return
	}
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

// migrate applies the migrations the database has not had, under the
// auditor's lock, and does nothing else: it binds nothing, reads no topic and
// serves nothing. A database is prepared this way before data is copied into
// it, so that no auditor ever serves on it while it is empty.
func migrate(ctx context.Context, databaseURL string, log *slog.Logger) error {
	if databaseURL == "" {
		return errors.New("AUDITOR_DATABASE_URL is required")
	}
	ctx, cancel := context.WithTimeout(ctx, startupTimeout)
	defer cancel()
	db, err := store.Connect(ctx, databaseURL)
	if err != nil {
		return err
	}
	defer db.Close()
	lock, err := db.LockAuditor(ctx)
	if errors.Is(err, store.ErrLocked) {
		return errors.New("another auditor is running on this database")
	}
	if err != nil {
		return err
	}
	defer lock.Release()
	applied, err := db.Migrate(ctx)
	if err != nil {
		return err
	}
	log.Info("database migrated", "applied", applied, "version", store.SchemaVersion)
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

	signals, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	// The loops also stop when the auditor's lock is lost.
	ctx, cancel := context.WithCancelCause(signals)
	defer cancel(nil)

	mirrorHTTP := &http.Client{Timeout: mirrorTimeout, CheckRedirect: noRedirect}
	startCtx, cancelStart := context.WithTimeout(ctx, startupTimeout)
	ledger, err := hcs.New(startCtx, hcs.Options{
		Network:   cfg.Network,
		Account:   cfg.AccountID,
		Key:       cfg.AccountKey,
		Topic:     cfg.ReceiptTopic,
		MirrorURL: cfg.MirrorURL,
		HTTP:      mirrorHTTP,
	})
	cancelStart()
	if err != nil {
		return err
	}
	defer ledger.Close()

	app, err := start(ctx, cancel, cfg, reg, ledger, mirrorHTTP, log, tuning{})
	if err != nil {
		return err
	}
	defer app.close()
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
		log.Info("listening", "addr", cfg.Addr, "indexer", cfg.IndexerURL,
			"network", cfg.Network, "account", cfg.AccountID, "topic", cfg.ReceiptTopic,
			"registry", cfg.RegistryFile, "names_file", cfg.NamesFile, "ens", cfg.ENSPrivateKey != "", "token_required", cfg.Token != "")
		errc <- srv.ListenAndServe()
	}()

	select {
	case err := <-errc:
		return err
	case <-ctx.Done():
	}

	log.Info("shutting down")
	shutdownCtx, cancelShutdown := context.WithTimeout(context.Background(), writeTimeout)
	defer cancelShutdown()
	if err := srv.Shutdown(shutdownCtx); err != nil {
		return err
	}
	if err := <-errc; !errors.Is(err, http.ErrServerClosed) {
		return err
	}
	// What is not settled or posted by now is in the database for the next
	// start.
	app.wait(stopTimeout)
	if cause := context.Cause(ctx); cause != nil && !errors.Is(cause, context.Canceled) {
		return cause
	}
	return nil
}

// tuning sets how often the loops look for work; zero values are the
// defaults. Tests shorten them.
type tuning struct {
	poll       time.Duration
	minBackoff time.Duration
	maxBackoff time.Duration
}

// app is the running auditor behind its HTTP handler.
type app struct {
	handler http.Handler
	store   *store.Store
	lock    *store.Lock
	// ens is nil when the ENS action is not configured.
	ens     *ens.Delister
	workers sync.WaitGroup
}

// wait gives the loops a moment to finish the step they are in after ctx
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

// close gives up the lock and the database. Call it after wait.
func (a *app) close() {
	if a.ens != nil {
		a.ens.Close()
	}
	a.lock.Release()
	a.store.Close()
}

// start connects to the database, migrates it, takes the auditor's lock,
// checks the binding, reconciles the database with the receipt log and
// starts the loops, which run until ctx ends. It fails, and the auditor does
// not start, when another auditor holds the lock, when the database belongs
// to another topic or account, or when the topic cannot be read. stop is
// called with the reason when the lock is lost while running.
func start(ctx context.Context, stop context.CancelCauseFunc, cfg config.Config, reg *registry.Registry, ledger outbox.Ledger, mirrorHTTP *http.Client, log *slog.Logger, tune tuning) (*app, error) {
	if tune.poll == 0 {
		tune.poll = time.Second
	}
	if tune.minBackoff == 0 {
		tune.minBackoff = 2 * time.Second
	}
	if tune.maxBackoff == 0 {
		tune.maxBackoff = time.Minute
	}

	startCtx, cancel := context.WithTimeout(ctx, startupTimeout)
	defer cancel()
	db, err := store.Connect(startCtx, cfg.DatabaseURL)
	if err != nil {
		return nil, err
	}
	a := &app{store: db}
	ok := false
	defer func() {
		if !ok {
			if a.ens != nil {
				a.ens.Close()
			}
			if a.lock != nil {
				a.lock.Release()
			}
			db.Close()
		}
	}()

	// Before the database is touched: an RPC of another chain stops the
	// start whatever else is right.
	if cfg.ENSPrivateKey != "" {
		if a.ens, err = startENS(startCtx, cfg, db, log); err != nil {
			return nil, err
		}
	}

	// The lock comes before anything is written: a second auditor must not
	// even reconcile.
	if a.lock, err = db.LockAuditor(startCtx); err != nil {
		if errors.Is(err, store.ErrLocked) {
			return nil, errors.New("another auditor is running on this database: the settle loop and the publisher must run in one process at a time")
		}
		return nil, err
	}
	applied, err := db.Migrate(startCtx)
	if err != nil {
		return nil, err
	}
	if len(applied) > 0 {
		log.Info("database migrated", "applied", applied)
	}
	if err := db.Bind(startCtx, cfg.Network, cfg.AccountID, cfg.ReceiptTopic); err != nil {
		return nil, err
	}

	rebuildCtx, cancelRebuild := context.WithTimeout(ctx, rebuildTimeout)
	defer cancelRebuild()
	read, err := shared.ReadTopic(rebuildCtx, shared.ReadOptions{
		TopicID:       cfg.ReceiptTopic,
		FromSequence:  1,
		MirrorNodeURL: cfg.MirrorURL,
		HTTPClient:    mirrorHTTP,
	})
	if err != nil {
		return nil, fmt.Errorf("the receipt log %s could not be read, so the scores cannot be checked against it: %w", cfg.ReceiptTopic, err)
	}

	var delisters []delist.Delister
	if cfg.NamesFile != "" {
		delisters = append(delisters, &delist.NamesFile{Path: cfg.NamesFile})
	}
	if a.ens != nil {
		delisters = append(delisters, a.ens)
	}
	delisting := delist.NewRunner(delisters, db, log, tune.poll, tune.minBackoff, tune.maxBackoff)

	svc := service.New(service.Options{
		Account:  cfg.AccountID,
		Topic:    cfg.ReceiptTopic,
		Registry: reg,
		Payments: indexer.New(cfg.IndexerURL, &http.Client{Timeout: indexerTimeout, CheckRedirect: noRedirect}),
		Store:    db,
		Actions:  delisting.Names(),
		Log:      log,
		Poll:     tune.poll,
	})
	if err := svc.Reconcile(rebuildCtx, read.Messages); err != nil {
		return nil, err
	}

	api := server.New(svc, cfg.Token, log)
	if a.ens != nil {
		api.ShowENSAddress(a.ens.Address().Hex())
	}
	a.handler = api.Handler()
	publisher := outbox.New(db, ledger, log, tune.poll)
	for _, work := range []func(context.Context){publisher.Run, svc.Run, delisting.Run} {
		a.workers.Go(func() { work(ctx) })
	}
	a.workers.Go(func() { watchLock(ctx, a.lock, stop, log) })
	ok = true
	return a, nil
}

// startENS makes the ENS delister from the auditor's key and asks the RPC
// for its chain. An RPC of another chain than Sepolia is an error: a wrong
// URL must not send a transaction elsewhere. An RPC that does not answer is
// not: delistings wait and retry, and every try asks for the chain again
// until Sepolia has answered once.
func startENS(ctx context.Context, cfg config.Config, txs ens.Transactions, log *slog.Logger) (*ens.Delister, error) {
	d, err := ens.New(ens.Options{
		RPCURL: cfg.ENSRPCURL, UniversalResolver: cfg.ENSUniversalResolver, Key: cfg.ENSPrivateKey,
		Transactions: txs, Log: log,
		HTTP: &http.Client{Timeout: ensTimeout, CheckRedirect: noRedirect},
	})
	if err != nil {
		return nil, fmt.Errorf("AUDITOR_ENS_PRIVATE_KEY: %w", err)
	}
	// The address, not the key: what the operator funds with Sepolia ETH and
	// grants the write role on the resolver.
	log.Info("ens delisting is on", "address", d.Address().Hex(), "rpc", d.RPCHost(),
		"universal_resolver", d.UniversalResolver().Hex())
	if err := d.CheckChain(ctx); err != nil {
		if errors.Is(err, ens.ErrWrongChain) {
			d.Close()
			return nil, fmt.Errorf("AUDITOR_ENS_RPC_URL: %w", err)
		}
		log.Warn("the ens RPC does not answer; delistings will retry until it does", "err", err.Error())
	}
	return d, nil
}

// watchLock stops the auditor when the connection that holds its lock is
// gone: Postgres has let the lock go, and another auditor may take it.
func watchLock(ctx context.Context, lock *store.Lock, stop context.CancelCauseFunc, log *slog.Logger) {
	ticker := time.NewTicker(lockCheck)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
		}
		checkCtx, cancel := context.WithTimeout(ctx, lockCheck)
		err := lock.Held(checkCtx)
		cancel()
		if err != nil && ctx.Err() == nil {
			log.Error("the auditor's lock is lost, stopping", "err", err.Error())
			stop(err)
			return
		}
	}
}
