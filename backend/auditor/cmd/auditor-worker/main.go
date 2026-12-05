// Command auditor-worker runs audits on one reference model server. It takes
// jobs for the models that server has from the auditor's queue in Postgres,
// runs each request on the reference model and writes back what it found.
// It decides nothing, posts nothing and holds no Hedera key.
package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"net"
	"net/http"
	"os"
	"os/signal"
	"sort"
	"syscall"
	"time"

	"github.com/zelenevn/probono/backend/auditor/internal/compare"
	"github.com/zelenevn/probono/backend/auditor/internal/config"
	"github.com/zelenevn/probono/backend/auditor/internal/reference"
	"github.com/zelenevn/probono/backend/auditor/internal/registry"
	"github.com/zelenevn/probono/backend/auditor/internal/store"
	"github.com/zelenevn/probono/backend/auditor/internal/worker"
)

const (
	connectTimeout = 30 * time.Second
	// How long the worker waits for the auditor to migrate the database.
	schemaWait = 2 * time.Minute
	// How long a job in progress gets to be given back when the worker stops.
	stopTimeout = 20 * time.Second
)

// noRedirect makes a client return a redirect instead of following it: the
// reference client has no reason to talk to a host the config does not name.
func noRedirect(*http.Request, []*http.Request) error {
	return http.ErrUseLastResponse
}

func main() {
	if len(os.Args) == 2 && os.Args[1] == "healthcheck" {
		if err := healthcheck(os.Getenv("AUDITOR_WORKER_ADDR")); err != nil {
			fmt.Fprintln(os.Stderr, "healthcheck:", err)
			os.Exit(1)
		}
		return
	}
	log := slog.New(slog.NewJSONHandler(os.Stdout, nil))
	if err := run(log); err != nil {
		log.Error("auditor-worker stopped", "err", err)
		os.Exit(1)
	}
}

// healthcheck asks the worker listening on addr for /healthz. A worker
// serves it only when AUDITOR_WORKER_ADDR is set.
func healthcheck(addr string) error {
	if addr == "" {
		return errors.New("AUDITOR_WORKER_ADDR is not set: the worker serves no /healthz")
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
	cfg, err := config.LoadWorker(os.Getenv, os.Hostname)
	if err != nil {
		return err
	}
	models, err := registry.LoadWorkerModels(cfg.ModelsFile)
	if err != nil {
		return err
	}

	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()

	connectCtx, cancel := context.WithTimeout(ctx, connectTimeout)
	db, err := store.Connect(connectCtx, cfg.DatabaseURL)
	cancel()
	if err != nil {
		return err
	}
	defer db.Close()
	// The worker never migrates: the schema is the auditor's. Say so while
	// waiting, or a worker started before its auditor looks hung.
	if version, err := db.Version(ctx); err == nil && version < store.SchemaVersion {
		log.Info("waiting for the auditor to migrate the database", "schema", version, "needed", store.SchemaVersion,
			"limit", schemaWait.String())
	}
	if err := db.WaitForSchema(ctx, schemaWait); err != nil {
		return err
	}

	w := worker.New(worker.Options{
		ID:     cfg.ID,
		Models: models,
		Queue:  db,
		// No client timeout: the worker bounds each reference call by context.
		Reference:        reference.New(cfg.ReferenceURL, cfg.ReferenceKey, &http.Client{CheckRedirect: noRedirect}),
		ReferenceTimeout: cfg.ReferenceTimeout,
		Lease:            cfg.Lease,
		Metric:           compare.Words{},
		Log:              log,
	})
	hashes := make([]string, 0, len(models))
	for hash := range models {
		hashes = append(hashes, hash)
	}
	sort.Strings(hashes)
	log.Info("working", "worker", cfg.ID, "reference", cfg.ReferenceURL, "models", hashes,
		"reference_timeout", cfg.ReferenceTimeout.String(), "lease", cfg.Lease.String(), "addr", cfg.Addr)

	done := make(chan struct{})
	go func() {
		w.Run(ctx)
		close(done)
	}()

	var srv *http.Server
	errc := make(chan error, 1)
	if cfg.Addr != "" {
		srv = &http.Server{
			Addr:              cfg.Addr,
			Handler:           health(db, cfg.ID),
			ReadHeaderTimeout: 10 * time.Second,
			ReadTimeout:       10 * time.Second,
			WriteTimeout:      10 * time.Second,
		}
		go func() { errc <- srv.ListenAndServe() }()
	}

	select {
	case err := <-errc:
		return err
	case <-ctx.Done():
	}
	log.Info("shutting down")
	if srv != nil {
		shutdownCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		srv.Shutdown(shutdownCtx)
		cancel()
	}
	// The job in progress is given back to the queue.
	select {
	case <-done:
	case <-time.After(stopTimeout):
	}
	return nil
}

// pinger is the database, as /healthz uses it.
type pinger interface {
	Ping(ctx context.Context) error
}

// health serves GET /healthz: 200 while the worker reaches its queue, 503
// when it does not.
func health(db pinger, id string) http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("/healthz", func(w http.ResponseWriter, r *http.Request) {
		ctx, cancel := context.WithTimeout(r.Context(), 2*time.Second)
		defer cancel()
		status, body := http.StatusOK, map[string]any{"status": "ok", "worker": id}
		if err := db.Ping(ctx); err != nil {
			status, body = http.StatusServiceUnavailable, map[string]any{"status": "database_unavailable", "worker": id}
		}
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(status)
		json.NewEncoder(w).Encode(body)
	})
	return mux
}
