// Package poller copies the escrow account's payments and the receipt log
// from the Mirror Node into the store.
package poller

import (
	"context"
	"log/slog"
	"sync/atomic"
	"time"

	"github.com/zelenevn/probono/backend/indexer/internal/mirror"
	"github.com/zelenevn/probono/backend/indexer/internal/payment"
	"github.com/zelenevn/probono/backend/indexer/internal/receipt"
	"github.com/zelenevn/probono/backend/indexer/internal/store"
)

// Mirror is the Mirror Node as the poller reads it.
type Mirror interface {
	Transfers(ctx context.Context, account string, after int64) (mirror.Page, error)
	Messages(ctx context.Context, topic string, after int64) (mirror.MessagePage, error)
	Ingested(ctx context.Context) (int64, error)
}

// Store is where the poller keeps what it read and its place in each source.
type Store interface {
	Cursor(ctx context.Context, source string) (int64, error)
	Save(ctx context.Context, source string, position int64, payments []payment.Payment) error
	SaveReceipts(ctx context.Context, source string, position int64, receipts []receipt.Receipt) error
	Checked(ctx context.Context, source string, at int64) error
}

type Config struct {
	// Escrow are the accounts whose outgoing transfers are payments.
	Escrow []string
	Asset  string
	// Topic is the receipt log.
	Topic    string
	Interval time.Duration
}

type Poller struct {
	mirror Mirror
	store  Store
	cfg    Config
	log    *slog.Logger
	now    func() time.Time

	// indexedAt is the start of the last pass that read every source to its
	// end, in Unix nanoseconds; 0 before the first one.
	indexedAt atomic.Int64
}

func New(mirror Mirror, store Store, cfg Config, log *slog.Logger) *Poller {
	return &Poller{mirror: mirror, store: store, cfg: cfg, log: log, now: time.Now}
}

// Run reads every source, waits for the interval and starts again, until ctx
// ends. A source that fails is read again on the next pass from where it
// stopped.
func (p *Poller) Run(ctx context.Context) {
	timer := time.NewTimer(0)
	defer timer.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-timer.C:
		}
		started := p.now()
		if p.pass(ctx) {
			p.indexedAt.Store(started.UnixNano())
		}
		timer.Reset(p.cfg.Interval)
	}
}

// IndexedAt is the time what is stored is complete up to: everything the
// Mirror Node showed then is in the store. It is the zero time until the
// first pass has read every source.
func (p *Poller) IndexedAt() time.Time {
	ns := p.indexedAt.Load()
	if ns == 0 {
		return time.Time{}
	}
	return time.Unix(0, ns)
}

// pass reads every source to its end and reports whether all of them got
// there.
func (p *Poller) pass(ctx context.Context) bool {
	complete := true
	for _, account := range p.cfg.Escrow {
		if err := p.readTransfers(ctx, account); err != nil {
			complete = false
			if ctx.Err() == nil {
				p.log.Error("reading transfers failed", "account", account, "err", err)
			}
		}
	}
	if err := p.readReceipts(ctx); err != nil {
		complete = false
		if ctx.Err() == nil {
			p.log.Error("reading receipts failed", "topic", p.cfg.Topic, "err", err)
		}
	}
	return complete && ctx.Err() == nil
}

// readTransfers copies the account's new payments page by page. Each page is
// saved with the cursor in one step, so a failure leaves the cursor at the
// last page that was stored in full.
func (p *Poller) readTransfers(ctx context.Context, account string) error {
	// The asset is part of the source: after a change of asset the account
	// is read again from its start.
	source := store.TransfersSource(account, p.cfg.Asset)
	after, err := p.store.Cursor(ctx, source)
	if err != nil {
		return err
	}
	for {
		page, err := p.mirror.Transfers(ctx, account, after)
		if err != nil {
			return err
		}
		var payments []payment.Payment
		for _, tx := range page.Transactions {
			if found, ok := payment.From(tx, account, p.cfg.Asset); ok {
				payments = append(payments, found)
			}
		}
		if page.Last > after {
			if err := p.store.Save(ctx, source, page.Last, payments); err != nil {
				return err
			}
			if len(payments) > 0 {
				p.log.Info("payments stored", "account", account, "count", len(payments))
			}
			after = page.Last
		}
		if !page.More {
			return nil
		}
	}
}

// readReceipts copies the receipt log's new receipts page by page, the same
// way, and then records how far the log has been read: up to the time the
// Mirror Node had taken in the ledger before the reads began. That time is
// what lets a payment be called unmatched: every receipt in its window had
// been taken in by then. It is the Mirror Node's time, so neither the
// Mirror Node falling behind nor this host's clock can move it ahead.
func (p *Poller) readReceipts(ctx context.Context) error {
	source := store.TopicSource(p.cfg.Topic)
	after, err := p.store.Cursor(ctx, source)
	if err != nil {
		return err
	}
	ingested, err := p.mirror.Ingested(ctx)
	if err != nil {
		return err
	}
	for {
		page, err := p.mirror.Messages(ctx, p.cfg.Topic, after)
		if err != nil {
			return err
		}
		var receipts []receipt.Receipt
		for _, m := range page.Messages {
			r, err := receipt.From(p.cfg.Topic, m)
			if err != nil {
				// Other message types share the log, and anyone can post.
				p.log.Debug("not a receipt", "topic", p.cfg.Topic, "sequence", m.Sequence, "why", err.Error())
				continue
			}
			receipts = append(receipts, r)
		}
		if page.Last > after {
			if err := p.store.SaveReceipts(ctx, source, page.Last, receipts); err != nil {
				return err
			}
			p.log.Info("receipt log read", "topic", p.cfg.Topic, "messages", len(page.Messages), "receipts", len(receipts))
			after = page.Last
		}
		if !page.More {
			return p.store.Checked(ctx, source, ingested)
		}
	}
}
