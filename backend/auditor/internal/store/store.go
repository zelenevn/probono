// Package store keeps the auditor's state in Postgres: the audits, the queue
// of jobs its workers take, their results, the scores, the outbox of messages
// for the receipt log and the delisting actions.
//
// Two rules hold it together. An audit and its job are one write, and a
// verdict, its score and its message are one write: nothing is ever saved
// but not queued. And only the auditor decides: a worker's rows are facts
// the auditor reads again when it settles.
package store

import (
	"context"
	"embed"
	"errors"
	"fmt"
	"io/fs"
	"path"
	"sync"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/jackc/pgx/v5/stdlib"
	"github.com/pressly/goose/v3"
	"github.com/pressly/goose/v3/lock"
)

// migrations are goose SQL migrations, applied in the order of their numbers.
//
//go:embed migrations/*.sql
var migrations embed.FS

// SchemaVersion is the number of the newest migration: the schema this code
// reads and writes. A worker waits for it; only the auditor migrates.
const SchemaVersion = 2

// migrationLockID is the key of the advisory lock a migration run holds. It
// is the auditor's own, not goose's default: advisory locks are per database,
// and other services migrate in the same one.
const migrationLockID int64 = 0x706261756474 // "pbaudt"

type Store struct {
	pool *pgxpool.Pool
	// failpoint, when set, is asked at the named steps of a settle and makes
	// it fail there. Only tests set it.
	failpoint func(step string) error
}

// maxConns caps the pool of the auditor and of each worker. They share their
// Postgres instance with the other services; the auditor keeps one of its
// connections for its lock.
const maxConns = 5

// poolConfig reads the database URL into the pool's settings, with the pool
// capped at maxConns. Errors do not carry the URL, which holds the password.
func poolConfig(databaseURL string) (*pgxpool.Config, error) {
	cfg, err := pgxpool.ParseConfig(databaseURL)
	if err != nil {
		return nil, errors.New("store: the database URL cannot be read")
	}
	cfg.MaxConns = maxConns
	return cfg, nil
}

// Connect opens the pool and checks that the database answers. It does not
// migrate. Errors do not carry the URL, which holds the password.
func Connect(ctx context.Context, databaseURL string) (*Store, error) {
	cfg, err := poolConfig(databaseURL)
	if err != nil {
		return nil, err
	}
	pool, err := pgxpool.NewWithConfig(ctx, cfg)
	if err != nil {
		return nil, fmt.Errorf("store: %w", err)
	}
	if err := pool.Ping(ctx); err != nil {
		pool.Close()
		return nil, fmt.Errorf("store: the database does not answer: %w", err)
	}
	return &Store{pool: pool}, nil
}

func (s *Store) Close() {
	s.pool.Close()
}

// Ping reports whether the database answers.
func (s *Store) Ping(ctx context.Context) error {
	return s.pool.Ping(ctx)
}

// Migrate applies the migrations the database has not had and returns their
// file names. A run holds a Postgres advisory lock, migrationLockID.
func (s *Store) Migrate(ctx context.Context) ([]string, error) {
	fsys, err := fs.Sub(migrations, "migrations")
	if err != nil {
		return nil, err
	}
	locker, err := lock.NewPostgresSessionLocker(lock.WithLockID(migrationLockID))
	if err != nil {
		return nil, err
	}
	// Closing the provider closes this view only; the pool stays open.
	db := stdlib.OpenDBFromPool(s.pool)
	provider, err := goose.NewProvider(goose.DialectPostgres, db, fsys, goose.WithSessionLocker(locker))
	if err != nil {
		db.Close()
		return nil, fmt.Errorf("store: migrate: %w", err)
	}
	defer provider.Close()
	results, err := provider.Up(ctx)
	if err != nil {
		return nil, fmt.Errorf("store: migrate: %w", err)
	}
	var applied []string
	for _, r := range results {
		applied = append(applied, path.Base(r.Source.Path))
	}
	return applied, nil
}

// Version is the number of the newest migration the database has had, 0 for
// a database no auditor has migrated yet.
func (s *Store) Version(ctx context.Context) (int64, error) {
	var version int64
	err := s.pool.QueryRow(ctx, `SELECT COALESCE(max(version_id), 0) FROM goose_db_version WHERE is_applied`).Scan(&version)
	var pgErr *pgconn.PgError
	if errors.As(err, &pgErr) && pgErr.Code == "42P01" { // undefined_table
		return 0, nil
	}
	if err != nil {
		return 0, fmt.Errorf("store: schema version: %w", err)
	}
	return version, nil
}

// ErrSchema: the database's schema is not the one this binary needs.
var ErrSchema = errors.New("store: wrong schema version")

// WaitForSchema returns once the database has exactly the schema this binary
// needs. An older schema is waited for, for at most limit: the auditor may
// still be migrating. A newer one fails at once: this binary is too old.
func (s *Store) WaitForSchema(ctx context.Context, limit time.Duration) error {
	deadline := time.Now().Add(limit)
	for {
		version, err := s.Version(ctx)
		switch {
		case err != nil:
			return err
		case version == SchemaVersion:
			return nil
		case version > SchemaVersion:
			return fmt.Errorf("%w: the database is at %d, this binary needs %d: update it", ErrSchema, version, SchemaVersion)
		case time.Now().After(deadline):
			return fmt.Errorf("%w: the database is at %d, this binary needs %d: start the auditor, which migrates", ErrSchema, version, SchemaVersion)
		}
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-time.After(time.Second):
		}
	}
}

// inTx runs fn in a transaction and commits it when fn returns nil.
func (s *Store) inTx(ctx context.Context, what string, fn func(pgx.Tx) error) error {
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return fmt.Errorf("store: %s: %w", what, err)
	}
	// After a commit this is a no-op.
	defer tx.Rollback(context.WithoutCancel(ctx))
	if err := fn(tx); err != nil {
		return fmt.Errorf("store: %s: %w", what, err)
	}
	if err := tx.Commit(ctx); err != nil {
		return fmt.Errorf("store: %s: %w", what, err)
	}
	return nil
}

// ErrBinding: the database belongs to another network, account or topic.
var ErrBinding = errors.New("store: the database is bound to something else")

// Bind ties the database to the network, account and topic it is first used
// with, and fails with ErrBinding when it was bound to others.
func (s *Store) Bind(ctx context.Context, network, account, topic string) error {
	return s.inTx(ctx, "bind", func(tx pgx.Tx) error {
		if _, err := tx.Exec(ctx,
			`INSERT INTO binding (network, account, topic) VALUES ($1, $2, $3) ON CONFLICT (id) DO NOTHING`,
			network, account, topic); err != nil {
			return err
		}
		var n, a, t string
		if err := tx.QueryRow(ctx, `SELECT network, account, topic FROM binding`).Scan(&n, &a, &t); err != nil {
			return err
		}
		if n != network || a != account || t != topic {
			return fmt.Errorf("%w: it holds the state of %s %s on topic %s, the config says %s %s on topic %s: give the new network, account or topic a database of its own",
				ErrBinding, n, a, t, network, account, topic)
		}
		return nil
	})
}

// ErrLocked: another auditor works on this database.
var ErrLocked = errors.New("store: another auditor holds the lock on this database")

// lockClass is the first key of the auditor's advisory lock; the second is
// the hash of the schema's name, so auditors on different schemas of one
// database do not exclude each other.
const lockClass = 0x70626175 // "pbau"

// Lock is the advisory lock that makes an auditor the only one. It lives on
// one connection, kept out of the pool until Release.
type Lock struct {
	mu   sync.Mutex
	conn *pgxpool.Conn
}

// LockAuditor takes the lock, or fails with ErrLocked when another session
// has it. The settle loop and the publisher must run in one process at a
// time: two would post in two orders.
func (s *Store) LockAuditor(ctx context.Context) (*Lock, error) {
	conn, err := s.pool.Acquire(ctx)
	if err != nil {
		return nil, fmt.Errorf("store: lock: %w", err)
	}
	var locked bool
	if err := conn.QueryRow(ctx, `SELECT pg_try_advisory_lock($1, hashtext(current_schema()))`, lockClass).Scan(&locked); err != nil {
		conn.Release()
		return nil, fmt.Errorf("store: lock: %w", err)
	}
	if !locked {
		conn.Release()
		return nil, ErrLocked
	}
	return &Lock{conn: conn}, nil
}

// Held checks that the connection the lock lives on still answers. When it
// does not, Postgres has let the lock go and the auditor must stop.
func (l *Lock) Held(ctx context.Context) error {
	l.mu.Lock()
	defer l.mu.Unlock()
	if l.conn == nil {
		return errors.New("store: the lock was released")
	}
	var one int
	if err := l.conn.QueryRow(ctx, `SELECT 1`).Scan(&one); err != nil {
		return fmt.Errorf("store: the connection that holds the auditor's lock is gone: %w", err)
	}
	return nil
}

// Release gives the lock up.
func (l *Lock) Release() {
	l.mu.Lock()
	defer l.mu.Unlock()
	if l.conn == nil {
		return
	}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	if _, err := l.conn.Exec(ctx, `SELECT pg_advisory_unlock($1, hashtext(current_schema()))`, lockClass); err != nil {
		// A connection that cannot unlock must not go back to the pool with
		// the lock on it.
		l.conn.Conn().Close(ctx)
	}
	l.conn.Release()
	l.conn = nil
}
