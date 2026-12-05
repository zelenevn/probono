package store

import (
	"context"
	"crypto/rand"
	"embed"
	"encoding/hex"
	"errors"
	"fmt"
	"io/fs"
	"log/slog"
	"path"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/jackc/pgx/v5/stdlib"
	"github.com/pressly/goose/v3"
	"github.com/pressly/goose/v3/lock"

	"github.com/zelenevn/probono/backend/provider-gateway/internal/receipt"
)

//go:embed migrations/*.sql
var migrations embed.FS

const (
	migrationLockID int64 = 0x70726f67617465
	maxConns        int32 = 5
)

type Store struct {
	pool *pgxpool.Pool
	dir  string
	log  *slog.Logger
}

var _ receipt.Queue = (*Store)(nil)

func Open(databaseURL, importDir string, log *slog.Logger) (*Store, error) {
	cfg, err := pgxpool.ParseConfig(databaseURL)
	if err != nil {
		return nil, errors.New("store: the database URL cannot be read")
	}
	cfg.MaxConns = maxConns
	pool, err := pgxpool.NewWithConfig(context.Background(), cfg)
	if err != nil {
		return nil, fmt.Errorf("store: %w", err)
	}
	return &Store{pool: pool, dir: importDir, log: log}, nil
}

func (s *Store) Close() {
	s.pool.Close()
}

func (s *Store) Migrate(ctx context.Context) ([]string, error) {
	fsys, err := fs.Sub(migrations, "migrations")
	if err != nil {
		return nil, err
	}
	locker, err := lock.NewPostgresSessionLocker(lock.WithLockID(migrationLockID))
	if err != nil {
		return nil, err
	}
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

func (s *Store) Prepare(ctx context.Context) error {
	applied, err := s.Migrate(ctx)
	if err != nil {
		return err
	}
	pending, err := s.Pending(ctx)
	if err != nil {
		return err
	}
	s.log.Info("receipt database ready", "migrations", applied, "pending", pending)
	return nil
}

func (s *Store) Import(ctx context.Context) error {
	if s.dir == "" {
		return nil
	}
	entries, refused, err := receipt.ReadDir(s.dir)
	if err != nil {
		return fmt.Errorf("store: import: %w", err)
	}
	for _, r := range refused {
		s.log.Error("receipt file not imported; it is left in place", "dir", s.dir, "file", r.Name, "reason", r.Reason)
	}
	imported := 0
	for _, e := range entries {
		var validStart *time.Time
		if e.Attempt != "" {
			validStart = &e.ValidStart
		}
		tag, err := s.pool.Exec(ctx,
			`INSERT INTO receipts (payment, message, attempt, valid_start, next_at, imported)
			 VALUES ($1, $2, NULLIF($3, ''), $4, now(), TRUE) ON CONFLICT (payment) DO NOTHING`,
			e.Payment, e.Message, e.Attempt, validStart)
		if err != nil {
			return fmt.Errorf("store: import %s: %w", e.Payment, err)
		}
		imported += int(tag.RowsAffected())
	}
	s.log.Info("receipt files imported", "import_dir", s.dir, "imported", imported, "already_there", len(entries)-imported,
		"refused", len(refused))
	return nil
}

func (s *Store) Pending(ctx context.Context) (int, error) {
	var n int
	if err := s.pool.QueryRow(ctx, `SELECT count(*) FROM receipts WHERE posted_at IS NULL`).Scan(&n); err != nil {
		return 0, fmt.Errorf("store: pending: %w", err)
	}
	return n, nil
}

func (s *Store) Add(ctx context.Context, payment string, message []byte) error {
	_, err := s.pool.Exec(ctx,
		`INSERT INTO receipts (payment, message, next_at) VALUES ($1, $2, now()) ON CONFLICT (payment) DO NOTHING`,
		payment, message)
	if err != nil {
		return fmt.Errorf("store: add: %w", err)
	}
	return nil
}

func (s *Store) Claim(ctx context.Context, lease time.Duration) (*receipt.Entry, error) {
	token := make([]byte, 16)
	rand.Read(token)
	var (
		e          receipt.Entry
		attempt    *string
		validStart *time.Time
	)
	err := s.pool.QueryRow(ctx,
		`UPDATE receipts SET lease_token = $1, lease_until = now() + $2::bigint * interval '1 microsecond'
		 WHERE payment = (
		     SELECT payment FROM receipts
		     WHERE posted_at IS NULL AND next_at <= now() AND (lease_until IS NULL OR lease_until <= now())
		     ORDER BY payment
		     LIMIT 1
		     FOR UPDATE SKIP LOCKED)
		   AND posted_at IS NULL AND (lease_until IS NULL OR lease_until <= now())
		 RETURNING payment, message, attempt, valid_start, failures, lease_token`,
		hex.EncodeToString(token), lease.Microseconds()).
		Scan(&e.Payment, &e.Message, &attempt, &validStart, &e.Failures, &e.Lease)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, fmt.Errorf("store: claim: %w", err)
	}
	if attempt != nil && validStart != nil {
		e.Attempt, e.ValidStart = *attempt, *validStart
	}
	return &e, nil
}

func (s *Store) SaveAttempt(ctx context.Context, e *receipt.Entry) error {
	tag, err := s.pool.Exec(ctx,
		`UPDATE receipts SET attempt = $3, valid_start = $4 WHERE payment = $1 AND lease_token = $2 AND posted_at IS NULL`,
		e.Payment, e.Lease, e.Attempt, e.ValidStart)
	if err != nil {
		return fmt.Errorf("store: save attempt: %w", err)
	}
	if tag.RowsAffected() == 0 {
		return receipt.ErrLeaseLost
	}
	return nil
}

func (s *Store) Release(ctx context.Context, e *receipt.Entry, wait time.Duration) error {
	tag, err := s.pool.Exec(ctx,
		`UPDATE receipts SET failures = $3, next_at = now() + $4::bigint * interval '1 microsecond', lease_token = NULL, lease_until = NULL
		 WHERE payment = $1 AND lease_token = $2 AND posted_at IS NULL`,
		e.Payment, e.Lease, e.Failures, wait.Microseconds())
	if err != nil {
		return fmt.Errorf("store: release: %w", err)
	}
	if tag.RowsAffected() == 0 {
		return receipt.ErrLeaseLost
	}
	return nil
}

func (s *Store) Posted(ctx context.Context, e *receipt.Entry, sequence uint64) error {
	_, err := s.pool.Exec(ctx,
		`UPDATE receipts SET posted_at = now(), topic_seq = NULLIF($2::bigint, 0), lease_token = NULL, lease_until = NULL
		 WHERE payment = $1 AND posted_at IS NULL`,
		e.Payment, int64(sequence))
	if err != nil {
		return fmt.Errorf("store: posted: %w", err)
	}
	return nil
}
