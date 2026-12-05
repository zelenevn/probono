package store

import (
	"fmt"
	"reflect"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/zelenevn/probono/backend/indexer/internal/grant"
)

const (
	feed     = "0.0.11726411"
	operator = "0.0.11700642"
	lab      = "0.0.11728963"
	otherLab = "0.0.11728964"

	// spendBy is the spendBy of the test grants, in Unix seconds; now is
	// well before it.
	spendBy = int64(1796403600)
)

var now = time.Unix(1796400000, 0)

var grantView = GrantView{Feed: feed, Operator: operator, Now: now}

// request is a canonical grant.request for the grant ID and account, built
// by hand and checked by the rules the poller reads the feed by.
func request(t *testing.T, grantID, account string, spendBy int64) []byte {
	t.Helper()
	message := fmt.Appendf(nil,
		`{"account":%q,"budget":"20000","fundBy":%d,"grantId":%q,"lab":"lab-signer-test.probono.eth",`+
			`"plan":[{"calls":2,"model":"llama-3.1-8b-instruct","provider":"node-1.probono.eth","unitPrice":"10000"}],`+
			`"specHash":%q,"specUri":"https://example.org/specs/%s.md","spendBy":%d,"title":"Test grant %s",`+
			`"type":"grant.request","v":1}`,
		account, max(spendBy-3600, 0), grantID, strings.Repeat("a1", 32), grantID, spendBy, grantID)
	if _, err := grant.ParseRequest(message); err != nil {
		t.Fatalf("request %s: %v\n%s", grantID, err, message)
	}
	return message
}

// accepted is the grant the poller makes of a request on the feed at seq,
// posted by lab.
func accepted(t *testing.T, seq int64, grantID, account string, spendBy int64) grant.Grant {
	t.Helper()
	message := request(t, grantID, account, spendBy)
	terms, err := grant.ParseRequest(message)
	if err != nil {
		t.Fatal(err)
	}
	return grant.Grant{
		Topic: feed, Sequence: seq, Consensus: t0 + seq, LabAccount: lab, Terms: terms,
		AccountCreated: t0 - 1000 + seq, CreationTxID: fmt.Sprintf("%s-%d-000000001", operator, 1796390000+seq),
		Message: message,
	}
}

// notice is a grant.result or grant.closed on the feed at seq.
func notice(t *testing.T, seq int64, postedBy, typ, grantID string) grant.Notice {
	t.Helper()
	message := fmt.Appendf(nil, `{"grantId":%q,"refunds":[],"spent":"0","type":"grant.closed","v":1}`, grantID)
	if typ == grant.Result {
		message = fmt.Appendf(nil, `{"grantId":%q,"resultHash":%q,"resultUri":"https://example.org/results/%s.json","type":"grant.result","v":1}`,
			grantID, strings.Repeat("e5", 32), grantID)
	}
	fields, err := grant.ParseNotice(message)
	if err != nil {
		t.Fatalf("notice %d: %v\n%s", seq, err, message)
	}
	return grant.Notice{Topic: feed, Sequence: seq, Consensus: t0 + seq, PostedBy: postedBy, NoticeFields: fields, Message: message}
}

func saveFeed(t *testing.T, s *Store, position int64, grants []grant.Grant, notices ...grant.Notice) {
	t.Helper()
	if err := s.SaveFeed(t.Context(), FeedSource(feed, operator), position, grants, notices); err != nil {
		t.Fatal(err)
	}
}

func listGrants(t *testing.T, s *Store, v GrantView, page Page) []GrantRow {
	t.Helper()
	rows, err := s.Grants(t.Context(), v, page)
	if err != nil {
		t.Fatal(err)
	}
	return rows
}

// summaries returns what is worked out about each grant, by grant ID: live or
// finished, and which notices count.
func summaries(t *testing.T, s *Store, v GrantView) map[string]string {
	t.Helper()
	out := map[string]string{}
	for _, g := range listGrants(t, s, v, Page{Limit: 1000}) {
		summary := "finished"
		if g.Live {
			summary = "live"
		}
		if g.Result != nil {
			summary += fmt.Sprintf(" result #%d", g.Result.Sequence)
		}
		if g.Closed != nil {
			summary += fmt.Sprintf(" closed #%d", g.Closed.Sequence)
		}
		out[g.GrantID] = summary
	}
	return out
}

// accounts returns each stored grant's account and request, by grant ID.
func accounts(t *testing.T, s *Store, v GrantView) map[string]string {
	t.Helper()
	out := map[string]string{}
	for _, g := range listGrants(t, s, v, Page{Limit: 1000}) {
		out[g.GrantID] = fmt.Sprintf("%s #%d", g.Account, g.Sequence)
	}
	return out
}

func count(t *testing.T, s *Store, table string) int {
	t.Helper()
	var n int
	if err := s.pool.QueryRow(t.Context(), "SELECT count(*) FROM "+table).Scan(&n); err != nil {
		t.Fatal(err)
	}
	return n
}

// A grant is read back as it was stored: the request as posted, its terms
// read from it, where and when it was posted and how its account was made.
func TestGrantIsReadAsStored(t *testing.T) {
	s, ctx := open(t)
	// grant.request/valid/unicode-title.json of packages/shared/fixtures:
	// text beyond ASCII and the smallest values the schema allows.
	message := []byte(`{"account":"0.0.1","budget":"0","fundBy":0,"grantId":"cafe-2026","lab":"lab-b.eth",` +
		`"plan":[{"calls":1,"model":"m","provider":"node-1.probono.eth","unitPrice":"0"}],` +
		`"specHash":"0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f",` +
		`"specUri":"ipfs://bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi","spendBy":0,` +
		`"title":"Étude «café» — 研究 🧪","type":"grant.request","v":1}`)
	terms, err := grant.ParseRequest(message)
	if err != nil {
		t.Fatal(err)
	}
	stored := grant.Grant{
		Topic: feed, Sequence: 7, Consensus: t0 + 7, LabAccount: lab, Terms: terms,
		AccountCreated: t0 - 5, CreationTxID: "0.0.11700642-1796390501-487525582", Message: message,
	}
	saveFeed(t, s, 7, []grant.Grant{stored})

	rows := listGrants(t, s, grantView, Page{Limit: 10})
	if len(rows) != 1 {
		t.Fatalf("grants = %+v", rows)
	}
	if !reflect.DeepEqual(rows[0].Grant, stored) {
		t.Errorf("grant = %+v\nwant %+v", rows[0].Grant, stored)
	}
	// Its spendBy is long past and nobody posted a notice.
	if rows[0].Live || rows[0].Result != nil || rows[0].Closed != nil {
		t.Errorf("worked out = %+v", rows[0])
	}
	one, found, err := s.Grant(ctx, grantView, "cafe-2026")
	if err != nil || !found || !reflect.DeepEqual(one, rows[0]) {
		t.Errorf("Grant = %+v, %v, %v\nwant %+v", one, found, err, rows[0])
	}
	if got, err := s.Cursor(ctx, FeedSource(feed, operator)); err != nil || got != 7 {
		t.Errorf("cursor = %d, %v; want 7", got, err)
	}
}

// Reading a page of the feed again, as after a crash between the Mirror
// Node's answer and the commit, changes nothing.
func TestSaveFeedIsIdempotent(t *testing.T) {
	s, _ := open(t)
	grants := []grant.Grant{
		accepted(t, 1, "grant-bf5599b2d4d33f01", "0.0.11728969", spendBy),
		accepted(t, 3, "grant-618cd77275eef0b0", "0.0.11728979", spendBy),
	}
	notices := []grant.Notice{
		notice(t, 2, lab, grant.Result, "grant-bf5599b2d4d33f01"),
		notice(t, 4, operator, grant.Closed, "grant-618cd77275eef0b0"),
	}

	saveFeed(t, s, 4, grants, notices...)
	before := listGrants(t, s, grantView, Page{Limit: 10})
	saveFeed(t, s, 4, grants, notices...)
	after := listGrants(t, s, grantView, Page{Limit: 10})

	if !reflect.DeepEqual(after, before) {
		t.Errorf("after the second save: %+v\nbefore: %+v", after, before)
	}
	equalMaps(t, "grant", summaries(t, s, grantView), map[string]string{
		"grant-bf5599b2d4d33f01": "live result #2",
		"grant-618cd77275eef0b0": "finished closed #4",
	})
	if n := count(t, s, "grants"); n != 2 {
		t.Errorf("%d grants stored", n)
	}
	if n := count(t, s, "grant_notices"); n != 2 {
		t.Errorf("%d notices stored", n)
	}
	if got, err := s.Cursor(t.Context(), FeedSource(feed, operator)); err != nil || got != 4 {
		t.Errorf("cursor = %d, %v; want 4", got, err)
	}
}

// Of the requests for one grant ID, or for one account, the first stays:
// across pages, and within a page whatever order it lists them in.
func TestFirstGrantWins(t *testing.T) {
	s, ctx := open(t)
	const (
		first   = "grant-bf5599b2d4d33f01"
		second  = "grant-618cd77275eef0b0"
		account = "0.0.11728969"
	)
	saveFeed(t, s, 2, []grant.Grant{
		accepted(t, 1, first, account, spendBy),
		accepted(t, 2, "grant-later-0001", "0.0.11728990", spendBy),
	})
	// A later page: the grant ID again for another account, the account
	// again for another grant ID, and one that takes neither.
	saveFeed(t, s, 5, []grant.Grant{
		accepted(t, 3, first, "0.0.11728980", spendBy),
		accepted(t, 4, "grant-later-0002", account, spendBy),
		accepted(t, 5, second, "0.0.11728979", spendBy),
	})
	// Two requests for one account, listed out of order within a page: the
	// earlier one, #6, stays.
	saveFeed(t, s, 7, []grant.Grant{
		accepted(t, 7, "grant-later-0003", "0.0.11728991", spendBy),
		accepted(t, 6, "grant-later-0004", "0.0.11728991", spendBy),
	})

	equalMaps(t, "grant", accounts(t, s, grantView), map[string]string{
		first:              account + " #1",
		"grant-later-0001": "0.0.11728990 #2",
		second:             "0.0.11728979 #5",
		"grant-later-0004": "0.0.11728991 #6",
	})

	for _, c := range []struct {
		topic, operator, grantID, account string
		want                              bool
	}{
		{feed, operator, first, "0.0.1", true},
		{feed, operator, "grant-unknown", account, true},
		{feed, operator, first, account, true},
		{feed, operator, "grant-unknown", "0.0.1", false},
		// A request refused later does not take its grant ID or account.
		{feed, operator, "grant-later-0002", "0.0.1", false},
		{feed, operator, "grant-later-0003", "0.0.1", false},
		{"0.0.11730527", operator, first, account, false},
		{feed, stranger, first, account, false},
	} {
		taken, err := s.GrantTaken(ctx, c.topic, c.operator, c.grantID, c.account)
		if err != nil || taken != c.want {
			t.Errorf("GrantTaken(%s, %s, %s, %s) = %v, %v; want %v", c.topic, c.operator, c.grantID, c.account, taken, err, c.want)
		}
	}
}

// A page of the feed is stored with its cursor or not at all.
func TestSaveFeedIsAtomic(t *testing.T) {
	s, ctx := open(t)
	saveFeed(t, s, 1, []grant.Grant{accepted(t, 1, "grant-bf5599b2d4d33f01", "0.0.11728969", spendBy)})

	// The second notice is of a type the table refuses, after a grant and a
	// notice of the same page went in.
	bad := notice(t, 4, operator, grant.Closed, "grant-bf5599b2d4d33f01")
	bad.Type = "grant.funding"
	err := s.SaveFeed(ctx, FeedSource(feed, operator), 4,
		[]grant.Grant{accepted(t, 2, "grant-618cd77275eef0b0", "0.0.11728979", spendBy)},
		[]grant.Notice{notice(t, 3, lab, grant.Result, "grant-bf5599b2d4d33f01"), bad})
	if err == nil {
		t.Fatal("SaveFeed stored a notice of another type")
	}

	if got, err := s.Cursor(ctx, FeedSource(feed, operator)); err != nil || got != 1 {
		t.Errorf("cursor = %d, %v; want 1", got, err)
	}
	equalMaps(t, "grant", summaries(t, s, grantView), map[string]string{"grant-bf5599b2d4d33f01": "live"})
	if n := count(t, s, "grant_notices"); n != 0 {
		t.Errorf("%d notices stored", n)
	}
}

// Anyone can post on the feed. A result counts only from the grant's lab and
// a close only from the operator; of those the first by sequence number
// counts, whether it came before the request or after.
func TestWhoseNoticesCount(t *testing.T) {
	s, _ := open(t)
	const (
		a = "grant-aaaa"
		b = "grant-bbbb"
		c = "grant-cccc"
	)
	other := accepted(t, 12, c, "0.0.11728992", spendBy)
	other.LabAccount = otherLab

	saveFeed(t, s, 6, nil,
		notice(t, 1, stranger, grant.Result, a), // not the lab
		notice(t, 2, lab, grant.Closed, a),      // the lab cannot close
		notice(t, 4, operator, grant.Result, a), // nor can the operator post the result
		notice(t, 5, lab, grant.Result, b),      // before b's request
		notice(t, 6, stranger, grant.Closed, b), // not the operator
	)
	saveFeed(t, s, 10_000, []grant.Grant{
		accepted(t, 3, a, "0.0.11728990", spendBy),
		accepted(t, 11, b, "0.0.11728991", spendBy),
		other,
	},
		// Stored out of order: the sequence number decides, not the order
		// of storing.
		notice(t, 8, lab, grant.Result, a),
		notice(t, 7, lab, grant.Result, a),
		notice(t, 10, operator, grant.Closed, b),
		notice(t, 9, operator, grant.Closed, b),
		notice(t, 10_000, lab, grant.Result, c), // lab is not c's lab
	)
	saveFeed(t, s, 10_004, nil,
		notice(t, 10_001, otherLab, grant.Result, c),
		notice(t, 10_002, operator, grant.Closed, c),
		// Stored last, so neither the first nor the last stored is the
		// first posted.
		notice(t, 10_003, lab, grant.Result, a),
		notice(t, 10_004, operator, grant.Closed, b),
	)

	equalMaps(t, "grant", summaries(t, s, grantView), map[string]string{
		a: "live result #7",
		b: "finished result #5 closed #9",
		c: "finished result #10001 closed #10002",
	})
	got, found, err := s.Grant(t.Context(), grantView, b)
	if err != nil || !found {
		t.Fatalf("Grant(%s) = %v, %v", b, found, err)
	}
	wantResult := NoticeRef{Sequence: 5, Consensus: t0 + 5, PostedBy: lab}
	wantClosed := NoticeRef{Sequence: 9, Consensus: t0 + 9, PostedBy: operator}
	if got.Result == nil || *got.Result != wantResult || got.Closed == nil || *got.Closed != wantClosed {
		t.Errorf("notices of %s = %+v, %+v; want %+v, %+v", b, got.Result, got.Closed, wantResult, wantClosed)
	}
}

// Which requests are grants depends on the operator: only accounts it created
// are grant accounts, and only its grant.closed closes one. Set to another,
// the indexer shows the grants of that one, as an empty database read under
// it would, with the closes that one posted; the grants of the first stay
// stored for when it is set back.
func TestGrantsOfAnotherOperator(t *testing.T) {
	s, ctx := open(t)
	const (
		id      = "grant-bf5599b2d4d33f01"
		account = "0.0.11728969"
		other   = "0.0.11728979"
	)
	ours := accepted(t, 1, id, account, spendBy)
	// The same grant ID, for an account the stranger opened.
	theirs := accepted(t, 2, id, other, spendBy)
	theirs.CreationTxID = stranger + "-1796390511-532265363"
	saveFeed(t, s, 4, []grant.Grant{ours},
		notice(t, 3, operator, grant.Closed, id),
		notice(t, 4, stranger, grant.Closed, id),
	)
	// The feed read again from its start for the stranger.
	if err := s.SaveFeed(ctx, FeedSource(feed, stranger), 4, []grant.Grant{theirs},
		[]grant.Notice{notice(t, 3, operator, grant.Closed, id), notice(t, 4, stranger, grant.Closed, id)}); err != nil {
		t.Fatal(err)
	}

	v := grantView
	v.Operator = stranger
	equalMaps(t, "grant of the operator", accounts(t, s, grantView), map[string]string{id: account + " #1"})
	equalMaps(t, "grant of the stranger", accounts(t, s, v), map[string]string{id: other + " #2"})
	equalMaps(t, "closes of the operator", summaries(t, s, grantView), map[string]string{id: "finished closed #3"})
	equalMaps(t, "closes of the stranger", summaries(t, s, v), map[string]string{id: "finished closed #4"})
	if g, found, err := s.Grant(ctx, v, id); err != nil || !found || g.Account != other {
		t.Errorf("Grant for the stranger = %+v, %v, %v", g, found, err)
	}
	if n := count(t, s, "grant_notices"); n != 2 {
		t.Errorf("%d notices stored", n)
	}
	for _, op := range []string{operator, stranger} {
		if got, err := s.Cursor(ctx, FeedSource(feed, op)); err != nil || got != 4 {
			t.Errorf("cursor for %s = %d, %v; want 4", op, got, err)
		}
	}
	if got, err := s.Cursor(ctx, FeedSource(feed, lab)); err != nil || got != 0 {
		t.Errorf("cursor for an operator never set = %d, %v; want 0", got, err)
	}
}

// A grant stays live until an hour after its spendBy, to the second, unless
// the operator closes it.
func TestGrantLiveness(t *testing.T) {
	s, _ := open(t)
	const (
		running = "grant-running"
		closed  = "grant-closed"
		far     = "grant-far"
		largest = 1<<53 - 1
	)
	saveFeed(t, s, 4, []grant.Grant{
		accepted(t, 1, running, "0.0.11728990", spendBy),
		accepted(t, 2, closed, "0.0.11728991", spendBy),
		// The latest spendBy a request can state; it must not overflow.
		accepted(t, 3, far, "0.0.11728992", largest),
	}, notice(t, 4, operator, grant.Closed, closed))

	at := func(seconds int64, nanos int64) GrantView {
		v := grantView
		v.Now = time.Unix(seconds, nanos)
		return v
	}
	deadline := spendBy + int64(LiveAfterSpendBy/time.Second)
	for _, c := range []struct {
		what string
		v    GrantView
		want string
	}{
		{"before spendBy", grantView, "live"},
		{"at spendBy", at(spendBy, 0), "live"},
		{"an hour after spendBy", at(deadline, 0), "live"},
		{"within the last second", at(deadline, 999_999_999), "live"},
		{"a second later", at(deadline+1, 0), "finished"},
	} {
		equalMaps(t, c.what, summaries(t, s, c.v), map[string]string{
			running: c.want,
			closed:  "finished closed #4",
			far:     "live",
		})
	}
}

// Pages follow each other by ID, newest first, with nothing left out or read
// twice.
func TestGrantPages(t *testing.T) {
	s, _ := open(t)
	for i := range int64(5) {
		saveFeed(t, s, i+1, []grant.Grant{accepted(t, i+1, fmt.Sprintf("grant-%04d", i), fmt.Sprintf("0.0.%d", 11728990+i), spendBy)})
	}
	ids := func(page Page) []int64 {
		t.Helper()
		var ids []int64
		for _, g := range listGrants(t, s, grantView, page) {
			ids = append(ids, g.ID)
		}
		return ids
	}

	all := ids(Page{Limit: 10})
	if len(all) != 5 || !slices.IsSortedFunc(all, func(a, b int64) int { return int(b - a) }) {
		t.Fatalf("all = %v, want 5 IDs, newest first", all)
	}
	first := ids(Page{Limit: 2})
	second := ids(Page{Limit: 2, Before: first[1]})
	third := ids(Page{Limit: 2, Before: second[1]})
	if got := slices.Concat(first, second, third); !slices.Equal(got, all) {
		t.Errorf("pages %v %v %v, want %v", first, second, third, all)
	}
	if rest := ids(Page{Limit: 2, Before: third[0]}); len(rest) != 0 {
		t.Errorf("past the last page: %v", rest)
	}
	// Newest first is the order of storing; the newest grant is the last
	// request.
	if rows := listGrants(t, s, grantView, Page{Limit: 1}); len(rows) != 1 || rows[0].GrantID != "grant-0004" {
		t.Errorf("newest = %+v", rows)
	}
}

// Grants and notices on another topic are neither listed nor counted, and a
// grant ID on another topic is no grant on the feed.
func TestGrantsOfAnotherTopic(t *testing.T) {
	s, ctx := open(t)
	const elsewhere = "0.0.11730527"
	const id = "grant-bf5599b2d4d33f01"

	theirs := accepted(t, 1, id, "0.0.11728969", spendBy)
	theirs.Topic = elsewhere
	otherOnly := accepted(t, 2, "grant-618cd77275eef0b0", "0.0.11728979", spendBy)
	otherOnly.Topic = elsewhere
	closing := notice(t, 3, operator, grant.Closed, id)
	closing.Topic = elsewhere
	result := notice(t, 4, lab, grant.Result, id)
	result.Topic = elsewhere
	if err := s.SaveFeed(ctx, FeedSource(elsewhere, operator), 4, []grant.Grant{theirs, otherOnly}, []grant.Notice{closing, result}); err != nil {
		t.Fatal(err)
	}

	equalMaps(t, "grant", summaries(t, s, grantView), map[string]string{})
	if _, found, err := s.Grant(ctx, grantView, otherOnly.GrantID); err != nil || found {
		t.Errorf("Grant of another topic = %v, %v", found, err)
	}

	// The same grant ID and account on the feed are a grant of their own.
	saveFeed(t, s, 1, []grant.Grant{accepted(t, 1, id, "0.0.11728969", spendBy)})
	equalMaps(t, "grant", summaries(t, s, grantView), map[string]string{id: "live"})
	if got, err := s.Cursor(ctx, FeedSource(feed, operator)); err != nil || got != 1 {
		t.Errorf("cursor of the feed = %d, %v; want 1", got, err)
	}
}

func TestUnknownGrant(t *testing.T) {
	s, ctx := open(t)
	saveFeed(t, s, 1, []grant.Grant{accepted(t, 1, "grant-bf5599b2d4d33f01", "0.0.11728969", spendBy)})

	got, found, err := s.Grant(ctx, grantView, "grant-618cd77275eef0b0")
	if err != nil || found || !reflect.DeepEqual(got, GrantRow{}) {
		t.Errorf("Grant = %+v, %v, %v", got, found, err)
	}
}

// A stored request that does not read, or that says another thing than its
// row, is an error rather than a grant with the wrong terms.
func TestStoredRequestMustRead(t *testing.T) {
	for name, change := range map[string]string{
		"not canonical":   `UPDATE grants SET message = replace(message, '"v":1', '"v": 1')`,
		"another spendBy": `UPDATE grants SET spend_by = spend_by + 1`,
		"another account": `UPDATE grants SET account = '0.0.1'`,
	} {
		t.Run(name, func(t *testing.T) {
			s, ctx := open(t)
			saveFeed(t, s, 1, []grant.Grant{accepted(t, 1, "grant-bf5599b2d4d33f01", "0.0.11728969", spendBy)})
			if _, err := s.pool.Exec(ctx, change); err != nil {
				t.Fatal(err)
			}
			if rows, err := s.Grants(ctx, grantView, Page{Limit: 10}); err == nil {
				t.Errorf("Grants = %+v, no error", rows)
			}
			if _, _, err := s.Grant(ctx, grantView, "grant-bf5599b2d4d33f01"); err == nil {
				t.Error("Grant: no error")
			}
		})
	}
}

// The grant tables come on an empty database, go down and come up again.
// Down takes the feed's cursors with the tables, so the feed is read again
// from its start rather than past what was dropped.
func TestGrantMigrationOnAnEmptyDatabase(t *testing.T) {
	s, ctx := open(t)
	if applied := s.Applied(); !slices.Contains(applied, "00003_grants.sql") {
		t.Fatalf("applied = %v", applied)
	}
	if rows := listGrants(t, s, grantView, Page{Limit: 10}); len(rows) != 0 {
		t.Errorf("grants = %+v", rows)
	}
	saveFeed(t, s, 50, []grant.Grant{accepted(t, 5, "grant-bf5599b2d4d33f01", "0.0.11728969", spendBy)},
		notice(t, 7, lab, grant.Result, "grant-bf5599b2d4d33f01"))
	saveReceipts(t, ctx, s, rcpt(1, t0+1, provider, "0.0.7-100-000000001", "1000"))

	goose, err := migrator(s.pool)
	if err != nil {
		t.Fatal(err)
	}
	defer goose.Close()
	if _, err := goose.DownTo(ctx, 2); err != nil {
		t.Fatalf("down: %v", err)
	}
	var tables []string
	rows, err := s.pool.Query(ctx, `SELECT table_name FROM information_schema.tables
		WHERE table_schema = current_schema() AND table_name IN ('grants', 'grant_notices', 'payments') ORDER BY table_name`)
	if err != nil {
		t.Fatal(err)
	}
	for rows.Next() {
		var name string
		if err := rows.Scan(&name); err != nil {
			t.Fatal(err)
		}
		tables = append(tables, name)
	}
	if err := rows.Err(); err != nil || !slices.Equal(tables, []string{"payments"}) {
		t.Errorf("tables after down = %v, %v", tables, err)
	}
	if _, err := goose.Up(ctx); err != nil {
		t.Fatalf("up again: %v", err)
	}
	if got, err := s.Cursor(ctx, FeedSource(feed, operator)); err != nil || got != 0 {
		t.Errorf("feed cursor after down and up = %d, %v; want 0", got, err)
	}
	// The receipt log's cursor is not the feed's.
	if got, err := s.Cursor(ctx, TopicSource(topic)); err != nil || got != 1 {
		t.Errorf("receipt log cursor after down and up = %d, %v; want 1", got, err)
	}
	if rows := listGrants(t, s, grantView, Page{Limit: 10}); len(rows) != 0 {
		t.Errorf("grants after down and up = %+v", rows)
	}
	saveFeed(t, s, 1, []grant.Grant{accepted(t, 1, "grant-bf5599b2d4d33f01", "0.0.11728969", spendBy)})
}

// A database that holds payments, receipts and cursors from before grants
// takes the grant tables and keeps its rows.
func TestGrantMigrationKeepsTheRowsFromBefore(t *testing.T) {
	databaseURL, ctx := database(t)
	pool, err := pgxpool.New(ctx, databaseURL)
	if err != nil {
		t.Fatal(err)
	}
	defer pool.Close()
	goose, err := migrator(pool)
	if err != nil {
		t.Fatal(err)
	}
	defer goose.Close()
	if _, err := goose.UpTo(ctx, 2); err != nil {
		t.Fatal(err)
	}
	const tx = "0.0.7-100-000000001"
	storeOldPayment(t, ctx, pool, tx, t0)
	if _, err := pool.Exec(ctx, `INSERT INTO cursors (source, position) VALUES ($1, $2)`, TransfersSource(oldPayer, usdc), t0); err != nil {
		t.Fatal(err)
	}
	s := &Store{pool: pool}
	saveReceipts(t, ctx, s, rcpt(1, t0+1, provider, tx, "100"))

	results, err := goose.UpTo(ctx, 3)
	if err != nil || len(results) != 1 || results[0].Source.Version != 3 {
		t.Fatalf("up to 3 = %v, %v", results, err)
	}
	if n := count(t, s, "payments"); n != 1 {
		t.Errorf("%d payments", n)
	}
	if cursor, err := s.Cursor(ctx, TransfersSource(oldPayer, usdc)); err != nil || cursor != t0 {
		t.Errorf("cursor = %d, %v", cursor, err)
	}
	// The receipt log and the feed keep apart cursors, also on one topic.
	saveFeed(t, s, 9, []grant.Grant{accepted(t, 9, "grant-bf5599b2d4d33f01", "0.0.11728969", spendBy)})
	if cursor, err := s.Cursor(ctx, TopicSource(topic)); err != nil || cursor != 1 {
		t.Errorf("topic cursor = %d, %v", cursor, err)
	}
	equalMaps(t, "grant", summaries(t, s, grantView), map[string]string{"grant-bf5599b2d4d33f01": "live"})
}

// The poller reads the accounts of the operator's grants on the feed, oldest
// grant first, each live or not by the rule Grants applies. Grants another
// operator opened the account of, or on another topic, are not read.
func TestGrantAccounts(t *testing.T) {
	s, ctx := open(t)
	theirs := accepted(t, 4, "grant-theirs", "0.0.11728993", spendBy)
	theirs.CreationTxID = stranger + "-1796390511-532265363"
	if err := s.SaveFeed(ctx, FeedSource(feed, stranger), 4, []grant.Grant{theirs}, nil); err != nil {
		t.Fatal(err)
	}
	elsewhere := accepted(t, 1, "grant-elsewhere", "0.0.11728994", spendBy)
	elsewhere.Topic = "0.0.11730527"
	if err := s.SaveFeed(ctx, FeedSource(elsewhere.Topic, operator), 1, []grant.Grant{elsewhere}, nil); err != nil {
		t.Fatal(err)
	}
	saveFeed(t, s, 2, []grant.Grant{
		accepted(t, 2, "grant-running", "0.0.11728990", spendBy),
		accepted(t, 1, "grant-closed", "0.0.11728991", spendBy),
	})
	saveFeed(t, s, 6, []grant.Grant{accepted(t, 5, "grant-far", "0.0.11728992", 1<<53-1)},
		notice(t, 6, operator, grant.Closed, "grant-closed"))

	read := func(v GrantView) []GrantAccount {
		t.Helper()
		got, err := s.GrantAccounts(ctx, v)
		if err != nil {
			t.Fatal(err)
		}
		// The same liveness as Grants gives.
		for _, g := range listGrants(t, s, v, Page{Limit: 1000}) {
			for _, a := range got {
				if a.GrantID == g.GrantID && a.Live != g.Live {
					t.Errorf("%s: live %v, Grants says %v", a.GrantID, a.Live, g.Live)
				}
			}
		}
		return got
	}
	// Stored in sequence order within a page. A closed grant finished when
	// the operator's grant.closed reached consensus.
	closedAt := t0 + 6
	want := []GrantAccount{
		{GrantID: "grant-closed", Account: "0.0.11728991", Created: t0 - 1000 + 1, Live: false, Finished: closedAt},
		{GrantID: "grant-running", Account: "0.0.11728990", Created: t0 - 1000 + 2, Live: true},
		{GrantID: "grant-far", Account: "0.0.11728992", Created: t0 - 1000 + 5, Live: true},
	}
	if got := read(grantView); !slices.Equal(got, want) {
		t.Errorf("accounts = %+v\nwant %+v", got, want)
	}

	later := grantView
	later.Now = time.Unix(spendBy+int64(LiveAfterSpendBy/time.Second)+1, 0)
	// A grant past its spendBy finished at the end of LiveAfterSpendBy; one
	// the operator closed before that keeps the earlier time.
	want[1].Live, want[1].Finished = false, (spendBy+int64(LiveAfterSpendBy/time.Second))*1e9
	if got := read(later); !slices.Equal(got, want) {
		t.Errorf("accounts an hour and a second after spendBy = %+v\nwant %+v", got, want)
	}

	v := grantView
	v.Operator = stranger
	if got, want := read(v), []GrantAccount{{GrantID: "grant-theirs", Account: "0.0.11728993", Created: t0 - 1000 + 4, Live: true}}; !slices.Equal(got, want) {
		t.Errorf("accounts of the stranger = %+v\nwant %+v", got, want)
	}
	v = grantView
	v.Feed = "0.0.11730529"
	if got := read(v); len(got) != 0 {
		t.Errorf("accounts on a topic without grants = %+v", got)
	}
}
