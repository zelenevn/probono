// Package poller copies the grants on the request feed, the transfers of
// their accounts and the receipt log from the Mirror Node into the store.
package poller

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"sync/atomic"
	"time"

	"github.com/zelenevn/probono/backend/indexer/internal/grant"
	"github.com/zelenevn/probono/backend/indexer/internal/mirror"
	"github.com/zelenevn/probono/backend/indexer/internal/receipt"
	"github.com/zelenevn/probono/backend/indexer/internal/store"
	"github.com/zelenevn/probono/backend/indexer/internal/transfer"
)

// finishedEvery is how many passes apart the settled accounts of finished
// grants are read; the first pass after a start reads them all. Little moves
// in an account once its grant is finished and all that was made before is
// stored, and their number only grows, while each costs a request to the
// Mirror Node.
const finishedEvery = 10

// Mirror is the Mirror Node as the poller reads it.
type Mirror interface {
	Transfers(ctx context.Context, account string, after int64) (mirror.Page, error)
	Messages(ctx context.Context, topic string, after int64) (mirror.MessagePage, error)
	Ingested(ctx context.Context) (int64, error)
	AccountOrigin(ctx context.Context, account string) (mirror.Origin, error)
}

// Store is where the poller keeps what it read and its place in each source.
type Store interface {
	Cursor(ctx context.Context, source string) (int64, error)
	SaveTransfers(ctx context.Context, source string, position int64, transfers []transfer.Transfer) error
	SaveReceipts(ctx context.Context, source string, position int64, receipts []receipt.Receipt) error
	Checked(ctx context.Context, source string, at int64) error
	SaveFeed(ctx context.Context, source string, position int64, grants []grant.Grant, notices []grant.Notice) error
	GrantTaken(ctx context.Context, topic, operator, grantID, account string) (bool, error)
	GrantAccounts(ctx context.Context, v store.GrantView) ([]store.GrantAccount, error)
}

type Config struct {
	// Asset is the asset the grants' accounts are read in.
	Asset string
	// Topic is the receipt log.
	Topic string
	// Feed is the request feed and Operator the policy signer's operator
	// account: only accounts it created are grant accounts.
	Feed     string
	Operator string
	// Lookups is how many grant accounts a pass may ask the Mirror Node
	// about, at least one. Anyone can post requests on the feed; without a
	// bound, requests posted faster than they can be checked would keep a
	// pass from ending.
	Lookups int
	// Lag is how far the Mirror Node may trail consensus, or one of its
	// clusters trail another.
	Lag      time.Duration
	Interval time.Duration
}

type Poller struct {
	mirror Mirror
	store  Store
	cfg    Config
	log    *slog.Logger
	now    func() time.Time

	// passes counts the passes since the start, and settledAccounts holds
	// the finished grants' accounts that are settled (see readGrantAccounts).
	// Only the goroutine that runs the passes uses them. The set is not kept
	// across a restart: the first pass after a start reads every account.
	passes          int
	settledAccounts map[string]bool
	// indexedAt is the time what is stored is complete up to, in Unix
	// nanoseconds; 0 before the first pass in which no source failed.
	indexedAt atomic.Int64
}

func New(mirror Mirror, store Store, cfg Config, log *slog.Logger) *Poller {
	return &Poller{mirror: mirror, store: store, cfg: cfg, log: log, now: time.Now, settledAccounts: map[string]bool{}}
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
		// It never goes back: what a pass found complete stays so, even when
		// the next one stops the feed at a request from before it.
		if upTo, ok := p.pass(ctx); ok && upTo.UnixNano() > p.indexedAt.Load() {
			p.indexedAt.Store(upTo.UnixNano())
		}
		timer.Reset(p.cfg.Interval)
	}
}

// IndexedAt is the time what is stored is complete up to: everything the
// Mirror Node showed then is in the store. It is the zero time until a pass
// has read every source as far as it could.
//
// The settled accounts of finished grants are the exception: a pass reads
// them only every finishedEvery passes, so what moved in one since may be
// missing. All that was made in it before its grant finished is stored.
func (p *Poller) IndexedAt() time.Time {
	ns := p.indexedAt.Load()
	if ns == 0 {
		return time.Time{}
	}
	return time.Unix(0, ns)
}

// pass reads every source as far as it can be read now. It reports whether
// none failed, and the time what is stored is then complete up to: the start
// of the pass, or, when the request feed stopped at a request it cannot
// decide on yet, just before that request. That is no failure, and keeps
// the time true: everything before the request is stored.
//
// The sources fail or succeed on their own. The request feed is read first,
// so that a grant it finds has its account read in the same pass. It asks
// the Mirror Node about at most Lookups accounts, so however many requests
// anyone posts, its read ends, and the grants' accounts and then the receipt
// log are read after it.
func (p *Poller) pass(ctx context.Context) (time.Time, bool) {
	started := p.now()
	upTo := started
	complete := true
	switch stoppedAt, err := p.readFeed(ctx); {
	case err != nil:
		complete = false
		if ctx.Err() == nil {
			p.log.Error("reading the request feed failed", "feed", p.cfg.Feed, "err", err)
		}
	case stoppedAt != 0:
		if before := time.Unix(0, stoppedAt-1); before.Before(upTo) {
			upTo = before
		}
	}
	read := p.readGrantAccounts(ctx, started, p.passes%finishedEvery == 0)
	if !read.complete {
		complete = false
	}
	if err := p.readReceipts(ctx); err != nil {
		complete = false
		if ctx.Err() == nil {
			p.log.Error("reading receipts failed", "topic", p.cfg.Topic, "err", err)
		}
	}
	p.passes++
	complete = complete && ctx.Err() == nil
	p.log.Info("pass done", "duration", p.now().Sub(started).String(),
		"live_accounts", read.live, "finished_accounts", read.finished, "complete", complete)
	return upTo, complete
}

// accountsRead is what a pass did with the grants' accounts.
type accountsRead struct {
	// live and finished count the accounts of live and of finished grants
	// the pass read, or tried to.
	live, finished int
	// complete is false when the accounts could not be listed or one of
	// them could not be read.
	complete bool
}

// readGrantAccounts reads the transfers of the grants' accounts: those of
// live grants, those of finished grants that are not settled, and with all
// the settled ones too. A grant's liveness is judged at started, the start of
// the pass. An account that fails does not stop the others.
//
// A finished grant's account is settled once a pass that began at least Lag
// after the grant finished has read it in full: by then every cluster of the
// Mirror Node shows all that was made in it before, so all of it is stored.
// Until then it is read every pass, as a live one is, so that a payment or
// refund made just before the grant closed is not left for the next tenth
// pass; nor is an account that is not stored in full because its read failed
// or it was never read, as when a grant is accepted already finished.
func (p *Poller) readGrantAccounts(ctx context.Context, started time.Time, all bool) accountsRead {
	accounts, err := p.store.GrantAccounts(ctx, store.GrantView{Feed: p.cfg.Feed, Operator: p.cfg.Operator, Now: started})
	if err != nil {
		if ctx.Err() == nil {
			p.log.Error("listing the grants' accounts failed", "feed", p.cfg.Feed, "err", err)
		}
		return accountsRead{}
	}
	read := accountsRead{complete: true}
	for _, account := range accounts {
		settled := p.settledAccounts[account.Account]
		switch {
		case account.Live:
			read.live++
		case all || !settled:
			read.finished++
		default:
			continue
		}
		if err := p.readTransfers(ctx, account); err != nil {
			// The account stays as it was: one that is not settled is read
			// again in the next pass.
			read.complete = false
			if ctx.Err() == nil {
				p.log.Error("reading transfers failed", "grant", account.GrantID, "account", account.Account, "err", err)
			}
			continue
		}
		if !settled && p.settles(account, started) {
			p.settledAccounts[account.Account] = true
		}
	}
	return read
}

// settles reports whether a read of the account that succeeded in a pass
// that began at started settles it: whether its grant finished at least the
// Mirror Node's lag before then.
func (p *Poller) settles(account store.GrantAccount, started time.Time) bool {
	return !account.Live && !time.Unix(0, account.Finished).Add(p.cfg.Lag).After(started)
}

// readTransfers copies the grant account's new transfers in the asset page
// by page: credits and refunds as well as payments, so that each can be told
// apart later without reading the account again. Each page is saved with the
// cursor in one step, so a failure leaves the cursor at the last page that
// was stored in full.
func (p *Poller) readTransfers(ctx context.Context, account store.GrantAccount) error {
	// The asset is part of the source: after a change of asset the account
	// is read again from its start.
	source := store.TransfersSource(account.Account, p.cfg.Asset)
	after, err := p.store.Cursor(ctx, source)
	if err != nil {
		return err
	}
	if after == 0 && account.Created > 0 {
		// Nothing moved in the account before it was made. The Mirror Node
		// searches 60 days at a time, so read from 0 a new account would
		// take a request for every 60 days of the ledger's history first.
		after = account.Created - 1
	}
	for {
		page, err := p.mirror.Transfers(ctx, account.Account, after)
		if err != nil {
			return err
		}
		var transfers []transfer.Transfer
		for _, tx := range page.Transactions {
			// A transaction that did not move the account's balance in the
			// asset, as one that touched only its HBAR, is no transfer here.
			if found, ok := transfer.From(tx, account.Account, p.cfg.Asset); ok {
				transfers = append(transfers, found)
			}
		}
		if page.Last > after {
			if err := p.store.SaveTransfers(ctx, source, page.Last, transfers); err != nil {
				return err
			}
			if len(transfers) > 0 {
				p.log.Info("transfers stored", "grant", account.GrantID, "account", account.Account, "count", len(transfers))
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

// readFeed copies the request feed's grants and notices page by page, the
// same way. Whether a grant.request is a grant rests on what the Mirror Node
// shows about its account, so a request it gives no answer for stops the
// read there with the error: the messages before it are saved, and the next
// pass starts at it. Reading on past it could take a later request for the
// same grant or account in its place.
//
// A request that cannot be decided on yet stops the read the same way, but
// nothing failed: the request is too young for what the Mirror Node does not
// show about its account to be an answer, or the pass has asked about as many
// accounts as it may. stoppedAt is then its consensus time; it is 0 when the
// read got to the end of the feed.
func (p *Poller) readFeed(ctx context.Context) (stoppedAt int64, err error) {
	// The operator is part of the source: after a change of operator every
	// request is judged again, from the start of the feed.
	source := store.FeedSource(p.cfg.Feed, p.cfg.Operator)
	after, err := p.store.Cursor(ctx, source)
	if err != nil {
		return 0, err
	}
	seen := &origins{mirror: p.mirror, shown: map[string]mirror.Origin{}, left: p.cfg.Lookups}
	for {
		page, err := p.mirror.Messages(ctx, p.cfg.Feed, after)
		if err != nil {
			return 0, err
		}
		read, err := p.readFeedPage(ctx, page, after, seen)
		if read.last > after {
			if saveErr := p.store.SaveFeed(ctx, source, read.last, read.grants, read.notices); saveErr != nil {
				return 0, errors.Join(err, saveErr)
			}
			p.log.Info("request feed read", "feed", p.cfg.Feed, "messages", read.messages,
				"grants", len(read.grants), "notices", len(read.notices))
			after = read.last
		}
		if err != nil || read.stoppedAt != 0 || !page.More {
			return read.stoppedAt, err
		}
	}
}

// feedPage is what was read off a page of the feed, up to the message last.
type feedPage struct {
	last     int64
	messages int
	grants   []grant.Grant
	notices  []grant.Notice
	// stoppedAt is the consensus time of the request the read stopped at
	// without a failure, or 0.
	stoppedAt int64
}

// readFeedPage reads the page's messages in order. At a request it cannot
// decide on it stops, and last is the message before it: with the error when
// something failed, or with stoppedAt set when the request is left for a
// later pass.
func (p *Poller) readFeedPage(ctx context.Context, page mirror.MessagePage, after int64, seen *origins) (feedPage, error) {
	read := feedPage{last: after}
	for _, m := range page.Messages {
		err := p.readFeedMessage(ctx, m, &read, seen)
		if errors.Is(err, errLater) {
			read.stoppedAt = m.Consensus
			return read, nil
		}
		if err != nil {
			return read, err
		}
		read.last = m.Sequence
		read.messages++
	}
	read.last = page.Last
	return read, nil
}

// readFeedMessage adds the message to read if it is a notice or a grant.
func (p *Poller) readFeedMessage(ctx context.Context, m mirror.Message, read *feedPage, seen *origins) error {
	notice, noticeErr := grant.NoticeFrom(p.cfg.Feed, m)
	if noticeErr == nil {
		// Anyone may post a notice: whose counts is decided when it is read.
		read.notices = append(read.notices, notice)
		return nil
	}
	terms, requestErr := grant.ParseRequest(m.Payload)
	if requestErr != nil {
		// Anyone can post on the feed, and other message types may share it.
		p.log.Debug("not a grant message", "feed", p.cfg.Feed, "sequence", m.Sequence,
			"as_notice", noticeErr.Error(), "as_request", requestErr.Error())
		return nil
	}
	found, ok, err := p.grantFrom(ctx, m, terms, read.grants, seen)
	if ok {
		read.grants = append(read.grants, found)
	}
	return err
}

// errLater is why a request is left for a later pass with nothing failed.
var errLater = errors.New("left for a later pass")

// grantFrom decides whether the request is a grant: the first request for
// its grant ID and for its account that names an account the operator opened
// for the grant and for the request's payer. accepted are the grants read
// before it on its page, and seen is what the Mirror Node showed about
// accounts in this read. An error means the request cannot be decided on
// yet: errLater when nothing failed.
func (p *Poller) grantFrom(ctx context.Context, m mirror.Message, terms grant.Terms, accepted []grant.Grant, seen *origins) (grant.Grant, bool, error) {
	taken, err := p.taken(ctx, terms, accepted)
	if err != nil {
		return grant.Grant{}, false, err
	}
	if taken {
		// What a later request says about its account no longer matters, so
		// the Mirror Node is not asked.
		p.log.Info("later grant request ignored", "feed", p.cfg.Feed, "sequence", m.Sequence,
			"grant", terms.GrantID, "account", terms.Account)
		return grant.Grant{}, false, nil
	}
	origin, err := seen.of(ctx, terms.Account)
	var reason string
	switch {
	case err == nil:
		reason = grant.Check(terms, m.Payer, origin, p.cfg.Operator)
	case errors.Is(err, mirror.ErrNoAccount) && p.settled(m):
		reason = grant.NoAccount
	case errors.Is(err, mirror.ErrNoCreationRecord) && p.settled(m):
		// An account with a creation time has a record there; long after
		// the request, a Mirror Node that shows none is not catching up.
		reason = grant.NotCreatedByOperator
	case errors.Is(err, mirror.ErrNoAccount), errors.Is(err, mirror.ErrNoCreationRecord), errors.Is(err, errSpent):
		// A cluster of the Mirror Node that trails another would show no
		// account, or no record of its creation, for one made just before the
		// request; or the read may ask about no more accounts. The request is
		// decided on in a later pass, and nothing failed.
		p.log.Info("grant request left for a later pass", "feed", p.cfg.Feed, "sequence", m.Sequence,
			"grant", terms.GrantID, "account", terms.Account, "why", err.Error())
		return grant.Grant{}, false, errLater
	default:
		// No answer.
		return grant.Grant{}, false, fmt.Errorf("grant request %d: %w", m.Sequence, err)
	}
	if reason != "" {
		p.log.Info("grant request refused", "feed", p.cfg.Feed, "sequence", m.Sequence,
			"grant", terms.GrantID, "account", terms.Account, "reason", reason)
		return grant.Grant{}, false, nil
	}
	return grant.Grant{
		Topic:          p.cfg.Feed,
		Sequence:       m.Sequence,
		Consensus:      m.Consensus,
		LabAccount:     m.Payer,
		Terms:          terms,
		AccountCreated: origin.Created,
		CreationTxID:   origin.CreationTxID,
		Message:        m.Payload,
	}, true, nil
}

// taken reports whether a grant with the request's grant ID or account was
// accepted before it: on its page, among accepted, or in the store.
func (p *Poller) taken(ctx context.Context, terms grant.Terms, accepted []grant.Grant) (bool, error) {
	for _, g := range accepted {
		if g.GrantID == terms.GrantID || g.Account == terms.Account {
			return true, nil
		}
	}
	return p.store.GrantTaken(ctx, p.cfg.Feed, p.cfg.Operator, terms.GrantID, terms.Account)
}

// origins asks the Mirror Node about grant accounts for one read of the feed.
// It keeps what it was shown about each account, so a request that names one
// again costs no call, and it asks about at most left more, so that requests
// posted faster than they can be checked do not keep the read from ending.
type origins struct {
	mirror Mirror
	shown  map[string]mirror.Origin
	left   int
}

// errSpent is why origins did not ask: the read asked about as many accounts
// as it may.
var errSpent = errors.New("the pass asked the Mirror Node about as many accounts as it may")

// of returns what the Mirror Node shows about the account. Only an answer
// that shows the account is kept: one that does not may change within the
// read, when the account is made between two requests that name it.
func (o *origins) of(ctx context.Context, account string) (mirror.Origin, error) {
	if origin, ok := o.shown[account]; ok {
		return origin, nil
	}
	if o.left <= 0 {
		return mirror.Origin{}, errSpent
	}
	o.left--
	origin, err := o.mirror.AccountOrigin(ctx, account)
	if err != nil {
		return mirror.Origin{}, err
	}
	o.shown[account] = origin
	return origin, nil
}

// settled reports whether the message reached consensus at least the Mirror
// Node's lag ago: an account made before it, and the record that made it,
// are then shown by every cluster.
func (p *Poller) settled(m mirror.Message) bool {
	return !time.Unix(0, m.Consensus).Add(p.cfg.Lag).After(p.now())
}
