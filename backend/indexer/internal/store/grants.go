package store

import (
	"cmp"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"slices"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/zelenevn/probono/backend/indexer/internal/grant"
	"github.com/zelenevn/probono/backend/indexer/internal/transfer"
)

// LiveAfterSpendBy is how long after its spendBy a grant still counts as
// live, unless the operator closed it: the signer may still return money
// then.
const LiveAfterSpendBy = time.Hour

// FeedSource names the cursor of the request feed read for an operator. It
// is apart from TopicSource, so the feed and the receipt log never share a
// cursor even when they are set to the same topic. The operator is part of
// it, as the asset is of TransfersSource: which requests are grants depends
// on the operator, so after a change of operator the feed is read again from
// its start.
func FeedSource(topic, operator string) string {
	return "feed:" + topic + ":" + operator
}

// GrantView is what a read of grants is about and the rules it applies.
type GrantView struct {
	// Feed is the request feed; grants and notices from other topics are not
	// read.
	Feed string
	// Operator is the policy signer's operator account: only grants whose
	// account it created are read, and only its grant.closed closes one.
	Operator string
	// Now is the time a grant's liveness is judged at.
	Now time.Time
}

// NoticeRef points at a notice on the request feed.
type NoticeRef struct {
	Sequence  int64
	Consensus int64
	PostedBy  string
}

// GrantRow is a grant with what is worked out about it when it is read.
type GrantRow struct {
	// ID counts up in the order grants were stored.
	ID int64
	grant.Grant
	// Result is the first grant.result on the feed from the grant's lab
	// account that names the grant, or nil.
	Result *NoticeRef
	// Closed is the first grant.closed on the feed from the operator that
	// names the grant, or nil.
	Closed *NoticeRef
	// Live is true until the operator closes the grant or LiveAfterSpendBy
	// has passed since its spendBy.
	Live bool
}

// SaveFeed stores the grants and notices read from source and moves its
// cursor to position, all or nothing. A grant whose grant ID or account is
// already stored for its topic and the account that created its account is
// left out: the first one stays. A notice that is already stored is left as
// it is. Reading the same page twice changes nothing.
func (s *Store) SaveFeed(ctx context.Context, source string, position int64, grants []grant.Grant, notices []grant.Notice) error {
	return s.inTx(ctx, "save "+source, func(tx pgx.Tx) error {
		// In sequence order, so that of two grants in one page that share a
		// grant ID or an account the earlier one stays.
		for _, g := range slices.SortedStableFunc(slices.Values(grants), bySequence) {
			_, err := tx.Exec(ctx,
				`INSERT INTO grants (topic_id, seq, consensus_ns, lab_account, grant_id, account, fund_by, spend_by,
				                     account_created_ns, creation_tx_id, message)
				 VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
				 ON CONFLICT DO NOTHING`,
				g.Topic, g.Sequence, g.Consensus, g.LabAccount, g.GrantID, g.Account, g.FundBy, g.SpendBy,
				g.AccountCreated, g.CreationTxID, string(g.Message))
			if err != nil {
				return fmt.Errorf("grant %d: %w", g.Sequence, err)
			}
		}
		for _, n := range notices {
			_, err := tx.Exec(ctx,
				`INSERT INTO grant_notices (topic_id, seq, consensus_ns, posted_by, type, grant_id, message)
				 VALUES ($1, $2, $3, $4, $5, $6, $7)
				 ON CONFLICT (topic_id, seq) DO NOTHING`,
				n.Topic, n.Sequence, n.Consensus, n.PostedBy, n.Type, n.GrantID, string(n.Message))
			if err != nil {
				return fmt.Errorf("notice %d: %w", n.Sequence, err)
			}
		}
		return moveCursor(ctx, tx, source, position)
	})
}

func bySequence(a, b grant.Grant) int {
	return cmp.Compare(a.Sequence, b.Sequence)
}

// GrantTaken reports whether a grant with the grant ID or the account is
// already stored for the topic and the operator.
func (s *Store) GrantTaken(ctx context.Context, topic, operator, grantID, account string) (bool, error) {
	var taken bool
	err := s.pool.QueryRow(ctx,
		`SELECT EXISTS (SELECT 1 FROM grants
		                WHERE topic_id = $1 AND creator = $2 AND (grant_id = $3 OR account = $4))`,
		topic, operator, grantID, account).Scan(&taken)
	if err != nil {
		return false, fmt.Errorf("store: grant taken: %w", err)
	}
	return taken, nil
}

// selectGrants reads grants with what is worked out about them; the query
// that uses it adds the WHERE, from $5 on. $1 is the feed, $2 the operator,
// $3 the time of the read in Unix seconds and $4 LiveAfterSpendBy in seconds.
// Only the grants of the operator are read: those another operator created
// the account of were accepted under another setting.
//
// A notice counts when it comes from the account whose word it is: a result
// from the grant's lab, a close from the operator. The first by sequence
// number counts, whether it came before the request or after; anyone else's
// notices are kept but never count.
const selectGrants = `
	SELECT g.id, g.topic_id, g.seq, g.consensus_ns, g.lab_account, g.account_created_ns, g.creation_tx_id, g.message,
	       g.grant_id, g.account, g.fund_by, g.spend_by,
	       r.seq, r.consensus_ns, r.posted_by,
	       c.seq, c.consensus_ns, c.posted_by,
	       ` + grantLive + `
	FROM grants g
	LEFT JOIN LATERAL (
	       SELECT n.seq, n.consensus_ns, n.posted_by FROM grant_notices n
	       WHERE n.topic_id = g.topic_id AND n.grant_id = g.grant_id
	         AND n.type = 'grant.result' AND n.posted_by = g.lab_account
	       ORDER BY n.seq LIMIT 1) r ON true` + grantClosed + `
	WHERE g.topic_id = $1 AND g.creator = $2 AND `

// grantClosed joins a grant g to the first grant.closed from the operator,
// $2, that names it, as c.
const grantClosed = `
	LEFT JOIN LATERAL (
	       SELECT n.seq, n.consensus_ns, n.posted_by FROM grant_notices n
	       WHERE n.topic_id = g.topic_id AND n.grant_id = g.grant_id
	         AND n.type = 'grant.closed' AND n.posted_by = $2
	       ORDER BY n.seq LIMIT 1) c ON true`

// grantLive is whether the grant g, joined by grantClosed, is live: not
// closed, and the time of the read, $3, at most $4 after its spendBy. In
// seconds, as the request states its times: spendBy may be up to 2^53-1,
// which in nanoseconds would not fit a bigint.
const grantLive = `c.seq IS NULL AND $3 <= g.spend_by + $4`

// grantArgs are the arguments $1 to $4 of selectGrants, then more.
func (v GrantView) grantArgs(more ...any) []any {
	return append([]any{v.Feed, v.Operator, v.Now.Unix(), int64(LiveAfterSpendBy / time.Second)}, more...)
}

// Grants returns a page of the grants on the view's feed, newest first.
func (s *Store) Grants(ctx context.Context, v GrantView, page Page) ([]GrantRow, error) {
	rows, err := s.pool.Query(ctx,
		selectGrants+`($5::bigint = 0 OR g.id < $5) ORDER BY g.id DESC LIMIT $6`,
		v.grantArgs(page.Before, page.Limit)...)
	if err != nil {
		return nil, fmt.Errorf("store: grants: %w", err)
	}
	grants, err := pgx.CollectRows(rows, scanGrant)
	if err != nil {
		return nil, fmt.Errorf("store: grants: %w", err)
	}
	return grants, nil
}

// Grant returns the grant with the grant ID on the view's feed; false when
// there is none.
func (s *Store) Grant(ctx context.Context, v GrantView, grantID string) (GrantRow, bool, error) {
	rows, err := s.pool.Query(ctx, selectGrants+`g.grant_id = $5`, v.grantArgs(grantID)...)
	if err != nil {
		return GrantRow{}, false, fmt.Errorf("store: grant %s: %w", grantID, err)
	}
	g, err := pgx.CollectOneRow(rows, scanGrant)
	if errors.Is(err, pgx.ErrNoRows) {
		return GrantRow{}, false, nil
	}
	if err != nil {
		return GrantRow{}, false, fmt.Errorf("store: grant %s: %w", grantID, err)
	}
	return g, true, nil
}

// noticeColumns are a notice's columns of selectGrants, all null when no
// notice counts.
type noticeColumns struct {
	seq, consensus *int64
	postedBy       *string
}

func (c noticeColumns) ref() *NoticeRef {
	if c.seq == nil {
		return nil
	}
	return &NoticeRef{Sequence: *c.seq, Consensus: *c.consensus, PostedBy: *c.postedBy}
}

// scanGrant reads a row of selectGrants. The terms come from the stored
// request, read again by the rules it was accepted by; the columns the
// query works with must say the same, or the answer would not be the
// request's.
func scanGrant(row pgx.CollectableRow) (GrantRow, error) {
	var g GrantRow
	var message, grantID, account string
	var fundBy, spendBy int64
	var result, closed noticeColumns
	err := row.Scan(&g.ID, &g.Topic, &g.Sequence, &g.Consensus, &g.LabAccount, &g.AccountCreated, &g.CreationTxID, &message,
		&grantID, &account, &fundBy, &spendBy,
		&result.seq, &result.consensus, &result.postedBy,
		&closed.seq, &closed.consensus, &closed.postedBy,
		&g.Live)
	if err != nil {
		return GrantRow{}, err
	}
	terms, err := grant.ParseRequest([]byte(message))
	if err != nil {
		return GrantRow{}, fmt.Errorf("grant %d: the stored request does not read: %w", g.ID, err)
	}
	if terms.GrantID != grantID || terms.Account != account || terms.FundBy != fundBy || terms.SpendBy != spendBy {
		return GrantRow{}, fmt.Errorf("grant %d: the stored request does not say what its row says", g.ID)
	}
	g.Terms = terms
	g.Message = []byte(message)
	g.Result = result.ref()
	g.Closed = closed.ref()
	return g, nil
}

// GrantAccount is a grant's account as the poller reads it.
type GrantAccount struct {
	GrantID string
	Account string
	// Created is the consensus time of the account's creation, in
	// nanoseconds: nothing moved in it before.
	Created int64
	// Live is the grant's liveness at the view's time, as in GrantRow.
	Live bool
	// Finished is when a grant that is not live finished, in nanoseconds:
	// the operator's grant.closed or the end of LiveAfterSpendBy, whichever
	// came first; 0 for a live grant. Transfers made just before it may
	// reach the Mirror Node after it.
	Finished int64
}

// GrantAccounts returns the accounts of the grants on the view's feed, of the
// view's operator, oldest grant first.
func (s *Store) GrantAccounts(ctx context.Context, v GrantView) ([]GrantAccount, error) {
	rows, err := s.pool.Query(ctx,
		`SELECT g.grant_id, g.account, g.account_created_ns, `+grantLive+`,
		        CASE WHEN `+grantLive+` THEN 0
		             ELSE LEAST(c.consensus_ns,
		                        CASE WHEN g.spend_by + $4 < $3 THEN (g.spend_by + $4) * 1000000000 END) END
		 FROM grants g`+grantClosed+`
		 WHERE g.topic_id = $1 AND g.creator = $2
		 ORDER BY g.id`,
		v.grantArgs()...)
	if err != nil {
		return nil, fmt.Errorf("store: grant accounts: %w", err)
	}
	accounts, err := pgx.CollectRows(rows, func(row pgx.CollectableRow) (GrantAccount, error) {
		var a GrantAccount
		err := row.Scan(&a.GrantID, &a.Account, &a.Created, &a.Live, &a.Finished)
		return a, err
	})
	if err != nil {
		return nil, fmt.Errorf("store: grant accounts: %w", err)
	}
	return accounts, nil
}

// SaveTransfers stores the transfers read from source and moves its cursor
// to position, both or neither. A transfer that is already stored is left as
// it is, so reading the same page twice changes nothing. A transfer is one
// per account, asset and consensus time: a child record has its parent's
// transaction ID, but a consensus time of its own.
func (s *Store) SaveTransfers(ctx context.Context, source string, position int64, transfers []transfer.Transfer) error {
	return s.inTx(ctx, "save "+source, func(tx pgx.Tx) error {
		for _, t := range transfers {
			// A child record's transaction ID alone would not say which
			// record failed.
			name := fmt.Sprintf("transfer %s at %d", t.TxID, t.Consensus)
			others, err := othersJSON(t.Others)
			if err != nil {
				return fmt.Errorf("%s: %w", name, err)
			}
			_, err = tx.Exec(ctx,
				`INSERT INTO transfers (account, tx_id, consensus_ns, type, nonce, fee_payer, asset, amount, memo, others)
				 VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
				 ON CONFLICT (account, asset, consensus_ns) DO NOTHING`,
				t.Account, t.TxID, t.Consensus, t.Type, t.Nonce, t.FeePayer, t.Asset, t.Amount, t.Memo, others)
			if err != nil {
				return fmt.Errorf("%s: %w", name, err)
			}
		}
		return moveCursor(ctx, tx, source, position)
	})
}

// movement is a transfer.Movement as the others column holds it.
type movement struct {
	Account string `json:"account"`
	Amount  int64  `json:"amount"`
}

// othersJSON is the others column of a transfer: a JSON array, empty when no
// other account moved.
func othersJSON(others []transfer.Movement) (string, error) {
	out := make([]movement, 0, len(others))
	for _, m := range others {
		out = append(out, movement(m))
	}
	b, err := json.Marshal(out)
	return string(b), err
}
