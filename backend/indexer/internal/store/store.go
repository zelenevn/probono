// Package store keeps what the indexer has read from the ledger in Postgres.
//
// It holds facts only. Every row can be read again from the Mirror Node, so
// an empty database fills up to the same rows and the same answers. Which
// transfers are payments, and the states of payments and receipts, are worked
// out in the queries that read them.
package store

import (
	"context"
	"embed"
	"errors"
	"fmt"
	"io/fs"
	"path"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/jackc/pgx/v5/stdlib"
	"github.com/pressly/goose/v3"
	"github.com/pressly/goose/v3/lock"

	"github.com/zelenevn/probono/backend/indexer/internal/payment"
	"github.com/zelenevn/probono/backend/indexer/internal/receipt"
)

// migrations are goose SQL migrations, applied in the order of their numbers.
//
//go:embed migrations/*.sql
var migrations embed.FS

// migrationLockID is the key of the advisory lock a migration run holds. It
// is the indexer's own, not goose's default: advisory locks are per database,
// and other services migrate in the same one.
const migrationLockID int64 = 0x7062696e6478 // "pbindx"

// Payment states.
const (
	// Settled: the transfer is on the ledger and its receipt may still come.
	Settled = "settled"
	// Matched: a valid receipt names the transfer.
	Matched = "matched"
	// Unmatched: no valid receipt came within the receipt window.
	Unmatched = "unmatched"
)

// Why a receipt is not valid.
const (
	// NoTransfer: the indexer knows no payment out of a grant's account
	// with the receipt's transaction ID. It may still be read, if the
	// receipt came first.
	NoTransfer = "no_transfer"
	// NotFromPayee: the receipt was posted by an account other than the
	// payment's payee.
	NotFromPayee = "not_from_payee"
	// AmountMismatch: the receipt states another amount than was paid.
	AmountMismatch = "amount_mismatch"
	// Duplicate: an earlier receipt from the payee names the same payment.
	Duplicate = "duplicate"
	// Late: the receipt came after the receipt window.
	Late = "late"
)

// TransfersSource names the cursor of an account's transfers in an asset.
func TransfersSource(account, asset string) string {
	return "transfers:" + account + ":" + asset
}

// TopicSource names the cursor of a topic's messages.
func TopicSource(topic string) string {
	return "topic:" + topic
}

type Store struct {
	pool *pgxpool.Pool
	// applied are the migrations Open applied, by file name.
	applied []string
}

// maxConns caps the pool. The indexer shares its Postgres instance with the
// other services, and a pass reads its sources one after the other.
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

// Open connects to the database and applies the migrations it has not had
// yet. Errors do not carry the URL, which holds the password.
func Open(ctx context.Context, databaseURL string) (*Store, error) {
	cfg, err := poolConfig(databaseURL)
	if err != nil {
		return nil, err
	}
	pool, err := pgxpool.NewWithConfig(ctx, cfg)
	if err != nil {
		return nil, fmt.Errorf("store: %w", err)
	}
	applied, err := migrate(ctx, pool)
	if err != nil {
		pool.Close()
		return nil, fmt.Errorf("store: migrate: %w", err)
	}
	return &Store{pool: pool, applied: applied}, nil
}

// Applied lists the migrations Open applied, by file name; none when the
// database was up to date.
func (s *Store) Applied() []string {
	return s.applied
}

func (s *Store) Close() {
	s.pool.Close()
}

// migrator returns goose's provider for the migrations, over a database/sql
// view of the pool. A run holds a Postgres advisory lock, so two indexers
// that start together do not migrate at once. Closing the provider closes
// that view only (stdlib.OpenDBFromPool); the pool stays open.
func migrator(pool *pgxpool.Pool) (*goose.Provider, error) {
	fsys, err := fs.Sub(migrations, "migrations")
	if err != nil {
		return nil, err
	}
	locker, err := lock.NewPostgresSessionLocker(lock.WithLockID(migrationLockID))
	if err != nil {
		return nil, err
	}
	db := stdlib.OpenDBFromPool(pool)
	provider, err := goose.NewProvider(goose.DialectPostgres, db, fsys, goose.WithSessionLocker(locker))
	if err != nil {
		db.Close()
		return nil, err
	}
	return provider, nil
}

// migrate applies the migrations the database has not had and returns their
// file names.
func migrate(ctx context.Context, pool *pgxpool.Pool) ([]string, error) {
	provider, err := migrator(pool)
	if err != nil {
		return nil, err
	}
	defer provider.Close()
	results, err := provider.Up(ctx)
	if err != nil {
		return nil, err
	}
	var applied []string
	for _, r := range results {
		applied = append(applied, path.Base(r.Source.Path))
	}
	return applied, nil
}

// Cursor returns how far source has been read, or 0 when it never was.
func (s *Store) Cursor(ctx context.Context, source string) (int64, error) {
	var position int64
	err := s.pool.QueryRow(ctx, `SELECT position FROM cursors WHERE source = $1`, source).Scan(&position)
	if errors.Is(err, pgx.ErrNoRows) {
		return 0, nil
	}
	if err != nil {
		return 0, fmt.Errorf("store: cursor of %s: %w", source, err)
	}
	return position, nil
}

// SaveReceipts stores the receipts read from source, in sequence order, and
// moves its cursor to position, all or nothing.
//
// A receipt goes in as a duplicate when an earlier receipt on its topic names
// the same payment, from the same account, for the same amount; only the
// first of those can match the payment. Receipts from other accounts or for
// other amounts do not count against it, so a stranger who posts first
// cannot take the provider's place. A receipt that is already stored is left
// as it is.
func (s *Store) SaveReceipts(ctx context.Context, source string, position int64, receipts []receipt.Receipt) error {
	return s.inTx(ctx, "save "+source, func(tx pgx.Tx) error {
		for _, r := range receipts {
			_, err := tx.Exec(ctx,
				`INSERT INTO receipts (topic_id, seq, consensus_ns, posted_by, tx_id, amount, duplicate, message)
				 VALUES ($1, $2, $3, $4, $5, $6,
				         EXISTS (SELECT 1 FROM receipts
				                 WHERE topic_id = $1 AND tx_id = $5 AND posted_by = $4 AND amount = $6
				                   AND NOT duplicate AND seq < $2),
				         $7)
				 ON CONFLICT (topic_id, seq) DO NOTHING`,
				r.Topic, r.Sequence, r.Consensus, r.PostedBy, r.TxID, r.Amount, string(r.Message))
			if err != nil {
				return fmt.Errorf("receipt %d: %w", r.Sequence, err)
			}
		}
		return moveCursor(ctx, tx, source, position)
	})
}

// Checked records that source was read to its end by a read that began when
// the Mirror Node had taken in the ledger up to the given time, in
// nanoseconds since the epoch: everything up to it has been read. The time
// only moves forward.
func (s *Store) Checked(ctx context.Context, source string, at int64) error {
	_, err := s.pool.Exec(ctx,
		`INSERT INTO cursors (source, position, checked_ns) VALUES ($1, 0, $2)
		 ON CONFLICT (source) DO UPDATE SET checked_ns = GREATEST(cursors.checked_ns, EXCLUDED.checked_ns)`,
		source, at)
	if err != nil {
		return fmt.Errorf("store: checked %s: %w", source, err)
	}
	return nil
}

// moveCursor sets the cursor of source to position, never back.
func moveCursor(ctx context.Context, tx pgx.Tx, source string, position int64) error {
	_, err := tx.Exec(ctx,
		`INSERT INTO cursors (source, position) VALUES ($1, $2)
		 ON CONFLICT (source) DO UPDATE SET position = EXCLUDED.position
		 WHERE cursors.position < EXCLUDED.position`,
		source, position)
	if err != nil {
		return fmt.Errorf("cursor: %w", err)
	}
	return nil
}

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

// View is what a read is about and the rules it applies.
type View struct {
	// Asset is the asset payments are read in.
	Asset string
	// Topic is the receipt log.
	Topic string
	// Window is how long after its payment a receipt still counts, by
	// consensus time.
	Window time.Duration
	// Lag is how far the Mirror Node may trail consensus. A payment is
	// unmatched only once the receipt log has been read to its end at least
	// Window plus Lag after the payment, so a receipt that made the window
	// cannot still be on its way.
	Lag time.Duration
	// Feed and Operator pick the grants payments are read for, as in
	// GrantView: a payment is a transfer out of one of their accounts.
	Feed     string
	Operator string
	// Facilitator is the account that pays the fee of an x402 payment: a
	// debit of a grant's account is a payment only when it paid the fee.
	Facilitator string
}

// Page picks a slice of a list, newest first: at most Limit entries, those
// with an ID below Before, or the newest ones when Before is 0.
type Page struct {
	Before int64
	Limit  int
}

// PaymentRow is a payment with its state.
type PaymentRow struct {
	// ID is the transfer's: it counts up in the order transfers were stored.
	ID int64
	// GrantID is the grant whose account paid.
	GrantID string
	payment.Payment
	Status string
	// Receipt is the receipt that matched the payment, or nil.
	Receipt *ReceiptRef
}

// ReceiptRef points at a receipt on the receipt log.
type ReceiptRef struct {
	Sequence  int64
	Consensus int64
	PostedBy  string
}

// withPayments picks the payments out of the transfers, as a WITH clause
// that names them payments; the query that uses it goes on from $5. $1 is
// the asset, $2 the feed, $3 the operator and $4 the facilitator.
//
// A payment is a debit of a grant's account by a CRYPTOTRANSFER the
// facilitator submitted, that went whole to one other account, the payee:
// no other account moved in the asset. So a refund the operator pays to a
// donor is none, nor is a debit split between two accounts. An x402 payment
// is a top-level transfer, so a child record (nonce above 0) is none even
// when the facilitator paid its parent's fee, nor is a record of another
// type. Only the grants of the feed and the operator count, as in
// selectGrants, and an account is one grant's there.
//
// Receipts are matched by transaction ID, so it must name one payment at
// most. A child record has its parent's ID, and only the parent is a
// payment. A payment moves two accounts in the asset, and the payee's
// credit is no debit.
const withPayments = `
	WITH payments AS (
	       SELECT t.id, g.grant_id, t.tx_id, t.consensus_ns, t.account AS payer,
	              t.others->0->>'account' AS payee, t.asset, -t.amount AS amount
	       FROM transfers t
	       JOIN grants g ON g.topic_id = $2 AND g.creator = $3 AND g.account = t.account
	       WHERE t.asset = $1 AND t.amount < 0 AND t.type = 'CRYPTOTRANSFER' AND t.nonce = 0 AND t.fee_payer = $4
	         AND jsonb_array_length(t.others) = 1 AND (t.others->0->>'amount')::bigint = -t.amount)`

// paymentArgs are the arguments $1 to $4 of withPayments, then more.
func (v View) paymentArgs(more ...any) []any {
	return append([]any{v.Asset, v.Feed, v.Operator, v.Facilitator}, more...)
}

// selectPayments reads payments with their state. It goes after withPayments;
// the query that uses it may add columns, then goes on with paymentsFrom. A
// payment is matched by the first receipt that names it,
// comes from its payee, states its amount and reached consensus within the
// window. Only one receipt can be that: later ones with the same payment,
// sender and amount are stored as duplicates.
const selectPayments = `
	SELECT p.id, p.grant_id, p.tx_id, p.consensus_ns, p.payer, p.payee, p.asset, p.amount,
	       r.seq, r.consensus_ns, r.posted_by,
	       CASE WHEN r.seq IS NOT NULL                        THEN 'matched'
	            WHEN c.checked_ns >= p.consensus_ns + $6 + $7 THEN 'unmatched'
	            ELSE 'settled' END`

// paymentsFrom joins each payment p to the receipt that matched it, r. $5 is
// the receipt topic, $6 the window and $7 the lag in nanoseconds, and $8 the
// topic's cursor; the query that uses it adds the WHERE, from $9 on.
const paymentsFrom = `
	FROM payments p
	LEFT JOIN receipts r
	       ON r.topic_id = $5 AND r.tx_id = p.tx_id AND r.posted_by = p.payee
	      AND r.amount = p.amount::text AND NOT r.duplicate
	      AND r.consensus_ns <= p.consensus_ns + $6
	LEFT JOIN cursors c ON c.source = $8`

// stateArgs are the arguments $1 to $8 of withPayments and paymentsFrom, then
// more.
func (v View) stateArgs(more ...any) []any {
	return append(v.paymentArgs(v.Topic, v.Window.Nanoseconds(), v.Lag.Nanoseconds(), TopicSource(v.Topic)), more...)
}

// scanPayment reads a row of selectPayments, and the columns a query added
// to it into more.
func scanPayment(row pgx.CollectableRow, more ...any) (PaymentRow, error) {
	var p PaymentRow
	var seq, consensus *int64
	var postedBy *string
	err := row.Scan(append([]any{&p.ID, &p.GrantID, &p.TxID, &p.Consensus, &p.Payer, &p.Payee, &p.Asset, &p.Amount,
		&seq, &consensus, &postedBy, &p.Status}, more...)...)
	if err == nil && seq != nil {
		p.Receipt = &ReceiptRef{Sequence: *seq, Consensus: *consensus, PostedBy: *postedBy}
	}
	return p, err
}

// Payments returns a page of the payments in the view's asset, newest first,
// each with its state.
//
// grantID picks one grant's payments; "" picks every grant's.
func (s *Store) Payments(ctx context.Context, v View, page Page, grantID string) ([]PaymentRow, error) {
	rows, err := s.pool.Query(ctx, withPayments+selectPayments+paymentsFrom+`
		WHERE ($9::text = '' OR p.grant_id = $9) AND ($10::bigint = 0 OR p.id < $10)
		ORDER BY p.id DESC
		LIMIT $11`,
		v.stateArgs(grantID, page.Before, page.Limit)...)
	if err != nil {
		return nil, fmt.Errorf("store: payments: %w", err)
	}
	payments, err := pgx.CollectRows(rows, func(row pgx.CollectableRow) (PaymentRow, error) {
		return scanPayment(row)
	})
	if err != nil {
		return nil, fmt.Errorf("store: payments: %w", err)
	}
	return payments, nil
}

// PaymentReceipt is a payment with the receipt that matched it.
type PaymentReceipt struct {
	PaymentRow
	// Message is the matched receipt's message as posted, or nil when the
	// payment is not matched.
	Message []byte
}

// Payment returns the payment with the transaction ID among those Payments
// lists for the view, with its state as there; false when there is none. A
// transaction ID names one payment at most (see withPayments).
func (s *Store) Payment(ctx context.Context, v View, txID string) (PaymentReceipt, bool, error) {
	rows, err := s.pool.Query(ctx, withPayments+selectPayments+`, r.message`+paymentsFrom+`
		WHERE p.tx_id = $9`,
		v.stateArgs(txID)...)
	if err != nil {
		return PaymentReceipt{}, false, fmt.Errorf("store: payment %s: %w", txID, err)
	}
	p, err := pgx.CollectOneRow(rows, func(row pgx.CollectableRow) (PaymentReceipt, error) {
		var message *string
		payment, err := scanPayment(row, &message)
		p := PaymentReceipt{PaymentRow: payment}
		if err == nil && message != nil {
			p.Message = []byte(*message)
		}
		return p, err
	})
	if errors.Is(err, pgx.ErrNoRows) {
		return PaymentReceipt{}, false, nil
	}
	if err != nil {
		return PaymentReceipt{}, false, fmt.Errorf("store: payment %s: %w", txID, err)
	}
	return p, true, nil
}

// ReceiptRow is a receipt with its verdict.
type ReceiptRow struct {
	// ID counts up in the order receipts were stored.
	ID int64
	receipt.Receipt
	// Reason is why the receipt is not valid, or "" when it is.
	Reason string
}

// Receipts returns a page of the receipts on the view's topic, newest first,
// each with the reason it is not valid, if any. The reasons are checked in
// order, so a stranger's copy of a receipt is not from the payee rather than
// a duplicate.
func (s *Store) Receipts(ctx context.Context, v View, page Page) ([]ReceiptRow, error) {
	rows, err := s.pool.Query(ctx, withPayments+`
		SELECT r.id, r.topic_id, r.seq, r.consensus_ns, r.posted_by, r.tx_id, r.amount, r.message,
		       CASE WHEN p.tx_id IS NULL                      THEN 'no_transfer'
		            WHEN r.posted_by <> p.payee               THEN 'not_from_payee'
		            WHEN r.amount <> p.amount::text           THEN 'amount_mismatch'
		            WHEN r.duplicate                          THEN 'duplicate'
		            WHEN r.consensus_ns > p.consensus_ns + $6 THEN 'late'
		            ELSE '' END
		FROM receipts r
		LEFT JOIN payments p ON p.tx_id = r.tx_id
		WHERE r.topic_id = $5 AND ($7::bigint = 0 OR r.id < $7)
		ORDER BY r.id DESC
		LIMIT $8`,
		v.paymentArgs(v.Topic, v.Window.Nanoseconds(), page.Before, page.Limit)...)
	if err != nil {
		return nil, fmt.Errorf("store: receipts: %w", err)
	}
	receipts, err := pgx.CollectRows(rows, func(row pgx.CollectableRow) (ReceiptRow, error) {
		var r ReceiptRow
		var message string
		err := row.Scan(&r.ID, &r.Topic, &r.Sequence, &r.Consensus, &r.PostedBy, &r.TxID, &r.Amount, &message, &r.Reason)
		r.Message = []byte(message)
		return r, err
	})
	if err != nil {
		return nil, fmt.Errorf("store: receipts: %w", err)
	}
	return receipts, nil
}
