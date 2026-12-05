package mirror

import (
	"context"
	"fmt"
	"math"
	"net/http"
	"net/http/httptest"
	"net/url"
	"slices"
	"strconv"
	"strings"
	"testing"
	"time"
)

const (
	testAccount = "0.0.11669075"
	// testNext continues from the entry named second.
	testNext = `"/api/v1/transactions?account.id=0.0.11669075&order=asc&timestamp=gt:1796402576.772887104"`
)

// testNow is later than every entry below, and testLag how far the Mirror
// Node may trail consensus.
var (
	testNow = time.Unix(1796500000, 0)
	testLag = 30 * time.Second
)

// nextLink renders a next link with the given lower bound.
func nextLink(bound string) string {
	return `"/api/v1/transactions?account.id=0.0.11669075&order=asc&timestamp=` + bound + `"`
}

// entry renders one CRYPTOTRANSFER entry with no memo, as the Mirror Node
// sends it: memo_base64 "". transfers and tokenTransfers are raw JSON arrays.
func entry(id, consensus, result string, nonce int64, scheduled bool, transfers, tokenTransfers string) string {
	return `{"transaction_id":"` + id + `","consensus_timestamp":"` + consensus + `","result":"` + result +
		`","name":"CRYPTOTRANSFER","nonce":` + strconv.FormatInt(nonce, 10) + `,"scheduled":` + strconv.FormatBool(scheduled) +
		`,"memo_base64":"","transfers":` + transfers + `,"token_transfers":` + tokenTransfers + `}`
}

// withMemo gives an entry rendered by entry the memo_base64 memo, a raw JSON
// value; "" leaves the field out.
func withMemo(entry, memo string) string {
	const none = `"memo_base64":""`
	if !strings.Contains(entry, none) {
		panic("withMemo: the entry has a memo already")
	}
	if memo == "" {
		return strings.Replace(entry, none+",", "", 1)
	}
	return strings.Replace(entry, none, `"memo_base64":`+memo, 1)
}

// named gives an entry rendered by entry another name, a raw JSON value; ""
// leaves the field out.
func named(entry, name string) string {
	const transfer = `"name":"CRYPTOTRANSFER"`
	if !strings.Contains(entry, transfer) {
		panic("named: the entry has another name already")
	}
	if name == "" {
		return strings.Replace(entry, transfer+",", "", 1)
	}
	return strings.Replace(entry, transfer, `"name":`+name, 1)
}

// list renders a response; next is a raw JSON value, a quoted link or null.
func list(next string, entries ...string) string {
	return `{"transactions":[` + strings.Join(entries, ",") + `],"links":{"next":` + next + `}}`
}

const (
	hbarTransfers = `[{"account":"0.0.802","amount":416367,"is_approval":false},{"account":"0.0.7162784","amount":-416367,"is_approval":false},` +
		`{"account":"0.0.11669075","amount":-1000000,"is_approval":false},{"account":"0.0.11716993","amount":1000000,"is_approval":false}]`
	tokenTransfers = `[{"token_id":"0.0.429274","account":"0.0.11716993","amount":10000,"is_approval":false},` +
		`{"token_id":"0.0.429274","account":"0.0.11669075","amount":-10000,"is_approval":false}]`
)

var (
	first = entry("0.0.7162784-1796402135-388171470", "1796402142.467093339", "SUCCESS", 0, false, hbarTransfers, `[]`)
	// second has the memo "probono:grant-bf5599b2d4d33f01".
	second = withMemo(entry("0.0.7162784-1796402565-237310203", "1796402576.772887104", "SUCCESS", 0, false, `[]`, tokenTransfers),
		`"cHJvYm9ubzpncmFudC1iZjU1OTliMmQ0ZDMzZjAx"`)
)

// serve answers every request with body and records the last query.
func serve(t *testing.T, status int, body string) (*Client, *url.Values) {
	t.Helper()
	var query url.Values
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/api/v1/transactions" {
			t.Errorf("path = %q", r.URL.Path)
		}
		query = r.URL.Query()
		w.WriteHeader(status)
		w.Write([]byte(body))
	}))
	t.Cleanup(srv.Close)
	client := New(srv.URL+"/", srv.Client(), testLag)
	client.now = func() time.Time { return testNow }
	return client, &query
}

func TestTransfersReadsAPage(t *testing.T) {
	client, query := serve(t, http.StatusOK, list(testNext, first, second))

	page, err := client.Transfers(context.Background(), testAccount, 1796402000000000001)
	if err != nil {
		t.Fatal(err)
	}

	// No transactiontype: an asset moves by more than a CRYPTOTRANSFER.
	want := url.Values{
		"account.id": {testAccount},
		"result":     {"success"},
		"order":      {"asc"},
		"limit":      {"100"},
		"timestamp":  {"gt:1796402000.000000001"},
	}
	if query.Encode() != want.Encode() {
		t.Errorf("query = %q, want %q", query.Encode(), want.Encode())
	}
	if !page.More || page.Last != 1796402576772887104 || len(page.Transactions) != 2 {
		t.Fatalf("page = %+v", page)
	}
	hbar, token := page.Transactions[0], page.Transactions[1]
	if hbar.ID != "0.0.7162784-1796402135-388171470" || hbar.Consensus != 1796402142467093339 || hbar.Memo != "" ||
		hbar.Type != "CRYPTOTRANSFER" || hbar.Nonce != 0 ||
		len(hbar.Transfers) != 4 || hbar.Transfers[2] != (Transfer{Account: testAccount, Amount: -1000000}) {
		t.Errorf("first transaction = %+v", hbar)
	}
	if token.Memo != "probono:grant-bf5599b2d4d33f01" || len(token.TokenTransfers) != 2 ||
		token.TokenTransfers[1] != (TokenTransfer{TokenID: "0.0.429274", Account: testAccount, Amount: -10000}) {
		t.Errorf("second transaction = %+v", token)
	}
}

// The Mirror Node sends memo_base64 "" for a transaction without a memo, and
// may send null.
func TestTransfersReadsNoMemoAsEmpty(t *testing.T) {
	for _, memo := range []string{`""`, `null`} {
		client, _ := serve(t, http.StatusOK, list("null", withMemo(first, memo)))
		page, err := client.Transfers(context.Background(), testAccount, 0)
		if err != nil {
			t.Fatalf("%s: %v", memo, err)
		}
		if len(page.Transactions) != 1 || page.Transactions[0].Memo != "" {
			t.Errorf("%s: page = %+v", memo, page)
		}
	}
}

// The testnet Mirror Node's answer for the grant account 0.0.11728969 read
// from just before its creation, less a few fields the reader does not look
// at: the operator's two credits, without a memo.
func TestTransfersReadsALiveAnswer(t *testing.T) {
	const body = `{"transactions":[` +
		`{"batch_key":null,"bytes":null,"charged_tx_fee":105910934,"consensus_timestamp":"1796390511.205539996","entity_id":null,` +
		`"max_fee":"100000000","memo_base64":"","name":"CRYPTOTRANSFER","nft_transfers":[],"node":"0.0.5","nonce":0,` +
		`"parent_consensus_timestamp":null,"result":"SUCCESS","scheduled":false,"staking_reward_transfers":[],` +
		`"token_transfers":[{"token_id":"0.0.429274","account":"0.0.11700642","amount":-10000,"is_approval":false},` +
		`{"token_id":"0.0.429274","account":"0.0.11728969","amount":10000,"is_approval":false}],` +
		`"transaction_id":"0.0.11700642-1796390503-130771165",` +
		`"transfers":[{"account":"0.0.802","amount":105910934,"is_approval":false},{"account":"0.0.11700642","amount":-105910934,"is_approval":false}],` +
		`"valid_duration_seconds":"120","valid_start_timestamp":"1796390503.130771165"},` +
		`{"batch_key":null,"bytes":null,"charged_tx_fee":2076683,"consensus_timestamp":"1796390512.225708411","entity_id":null,` +
		`"max_fee":"100000000","memo_base64":"","name":"CRYPTOTRANSFER","nft_transfers":[],"node":"0.0.5","nonce":0,` +
		`"parent_consensus_timestamp":null,"result":"SUCCESS","scheduled":false,"staking_reward_transfers":[],` +
		`"token_transfers":[{"token_id":"0.0.429274","account":"0.0.11700642","amount":-15000,"is_approval":false},` +
		`{"token_id":"0.0.429274","account":"0.0.11728969","amount":15000,"is_approval":false}],` +
		`"transaction_id":"0.0.11700642-1796390508-829321488",` +
		`"transfers":[{"account":"0.0.802","amount":2076683,"is_approval":false},{"account":"0.0.11700642","amount":-2076683,"is_approval":false}],` +
		`"valid_duration_seconds":"120","valid_start_timestamp":"1796390508.829321488"}],` +
		`"links":{"next":null}}`
	client, _ := serve(t, http.StatusOK, body)

	page, err := client.Transfers(context.Background(), "0.0.11728969", 1796390506253854103)
	if err != nil {
		t.Fatal(err)
	}
	if page.More || page.Last != 1796390512225708411 || len(page.Transactions) != 2 {
		t.Fatalf("page = %+v", page)
	}
	for i, want := range []struct {
		id     string
		amount int64
	}{{"0.0.11700642-1796390503-130771165", 10000}, {"0.0.11700642-1796390508-829321488", 15000}} {
		tx := page.Transactions[i]
		if tx.ID != want.id || tx.Type != "CRYPTOTRANSFER" || tx.Nonce != 0 || tx.Memo != "" || len(tx.TokenTransfers) != 2 ||
			tx.TokenTransfers[1] != (TokenTransfer{TokenID: "0.0.429274", Account: "0.0.11728969", Amount: want.amount}) {
			t.Errorf("transaction %d = %+v", i, tx)
		}
	}
}

func TestTransfersFromTheStartSendsNoTimestamp(t *testing.T) {
	client, query := serve(t, http.StatusOK, list("null"))

	page, err := client.Transfers(context.Background(), testAccount, 0)
	if err != nil {
		t.Fatal(err)
	}
	if query.Has("timestamp") {
		t.Errorf("query = %q, want no timestamp", query.Encode())
	}
	if page.More || page.Last != 0 || len(page.Transactions) != 0 {
		t.Errorf("page = %+v", page)
	}
}

// A record of something that did not happen is left out, and the cursor
// still moves past it. The Mirror Node lists it among the successes.
func TestTransfersSkipsWhatDidNotHappen(t *testing.T) {
	failed := entry("0.0.7162784-1796402565-237310203", "1796402576.772887105", "SUCCESS_BUT_MISSING_EXPECTED_OPERATION", 0, false, hbarTransfers, `[]`)
	client, _ := serve(t, http.StatusOK, list("null", first, failed))
	page, err := client.Transfers(context.Background(), testAccount, 0)
	if err != nil {
		t.Fatal(err)
	}
	if len(page.Transactions) != 1 || page.Last != 1796402576772887105 {
		t.Errorf("page = %+v", page)
	}
}

// A transfer through a token's ERC-20 facade or a system contract is a child
// record of the contract call: it has the call's transaction ID, a nonce
// above 0 and its own consensus time. It is kept, as is a record of any
// type, whether or not it moved anything; what it did to an account is the
// reader's to judge.
func TestTransfersKeepsChildRecordsAndEveryType(t *testing.T) {
	const call = "0.0.11700642-1796402565-237310203"
	parent := named(entry(call, "1796402576.772887104", "SUCCESS", 0, false, hbarTransfers, `[]`), `"CONTRACTCALL"`)
	child := strings.Replace(entry(call, "1796402576.772887105", "SUCCESS", 1, false, `[]`, tokenTransfers),
		`"nonce":1,`, `"nonce":1,"parent_consensus_timestamp":"1796402576.772887104",`, 1)
	airdrop := named(entry("0.0.11700642-1796402570-000000001", "1796402580.000000001", "SUCCESS", 0, false, hbarTransfers, tokenTransfers),
		`"TOKENAIRDROP"`)
	client, _ := serve(t, http.StatusOK, list("null", parent, child, airdrop))

	page, err := client.Transfers(context.Background(), testAccount, 0)
	if err != nil {
		t.Fatal(err)
	}
	type record struct {
		ID        string
		Consensus int64
		Type      string
		Nonce     int64
		Tokens    int
	}
	want := []record{
		{call, 1796402576772887104, "CONTRACTCALL", 0, 0},
		{call, 1796402576772887105, "CRYPTOTRANSFER", 1, 2},
		{"0.0.11700642-1796402570-000000001", 1796402580000000001, "TOKENAIRDROP", 0, 2},
	}
	var got []record
	for _, tx := range page.Transactions {
		got = append(got, record{tx.ID, tx.Consensus, tx.Type, tx.Nonce, len(tx.TokenTransfers)})
	}
	if !slices.Equal(got, want) || page.Last != 1796402580000000001 {
		t.Errorf("records = %+v, last %d\nwant %+v", got, page.Last, want)
	}
	if moved := page.Transactions[1].TokenTransfers[1]; moved != (TokenTransfer{TokenID: "0.0.429274", Account: testAccount, Amount: -10000}) {
		t.Errorf("the child record moved %+v", moved)
	}
}

// An executed scheduled transfer has its schedule's transaction ID and a
// consensus time of its own, after the record that set it off; both are
// kept.
func TestTransfersKeepsAScheduledTransfer(t *testing.T) {
	const id = "0.0.11733815-1796414081-787000507"
	schedule := named(entry(id, "1796414116.000281207", "SUCCESS", 0, false, hbarTransfers, `[]`), `"SCHEDULECREATE"`)
	scheduled := entry(id, "1796414116.000281208", "SUCCESS", 0, true, hbarTransfers, `[]`)
	client, _ := serve(t, http.StatusOK, list("null", schedule, scheduled))
	page, err := client.Transfers(context.Background(), testAccount, 0)
	if err != nil {
		t.Fatal(err)
	}
	if len(page.Transactions) != 2 || page.Transactions[1].ID != id || page.Transactions[1].Type != "CRYPTOTRANSFER" ||
		page.Transactions[1].Consensus != 1796414116000281208 {
		t.Errorf("page = %+v", page)
	}
}

// The Mirror Node searches 60 days at a time. A stretch it searched in full
// comes back with a next link to its end, whether it held some transfers or
// none, and the cursor moves to that end.
func TestTransfersFollowsAStretch(t *testing.T) {
	// Shaped like the real answer for 0.0.7162784 after 1761849464: 38
	// entries, then the end of the 60 days.
	client, _ := serve(t, http.StatusOK, list(nextLink("gt:1796460000.000000000"), first, second))

	page, err := client.Transfers(context.Background(), testAccount, 1791276000000000000)
	if err != nil {
		t.Fatal(err)
	}
	if !page.More || page.Last != 1796460000000000000 || len(page.Transactions) != 2 {
		t.Errorf("page = %+v", page)
	}
}

// The end of a stretch comes from the Mirror Node's clock, not from what it
// has taken in, so the cursor does not move there until the end is testLag
// in the past; the page then ends the read for now.
func TestTransfersWaitsForTheEndOfAStretchToSettle(t *testing.T) {
	settled := testNow.Add(-testLag)
	tooRecent := FormatTimestamp(settled.UnixNano() + 1)
	for _, test := range []struct {
		name     string
		body     string
		after    int64
		wantLast int64
		wantN    int
	}{
		{"a short page", list(nextLink("gt:"+tooRecent), first, second), 0, 1796402576772887104, 2},
		{"an empty page", list(nextLink("gt:" + tooRecent)), 1796402576772887104, 1796402576772887104, 0},
		{"an empty page in the future", list(nextLink("gt:1796500000.000000001")), 1796402576772887104, 1796402576772887104, 0},
	} {
		t.Run(test.name, func(t *testing.T) {
			client, _ := serve(t, http.StatusOK, test.body)
			page, err := client.Transfers(context.Background(), testAccount, test.after)
			if err != nil {
				t.Fatal(err)
			}
			if page.More || page.Last != test.wantLast || len(page.Transactions) != test.wantN {
				t.Errorf("page = %+v", page)
			}
		})
	}
	// At the settled time itself the cursor moves.
	client, _ := serve(t, http.StatusOK, list(nextLink("gt:"+FormatTimestamp(settled.UnixNano())), first, second))
	if page, err := client.Transfers(context.Background(), testAccount, 0); err != nil || !page.More || page.Last != settled.UnixNano() {
		t.Errorf("page = %+v, %v", page, err)
	}
}

// The Mirror Node searches 60 days at a time: a stretch with no transfers
// comes back empty with a next link to the end of it.
func TestTransfersFollowsAnEmptyStretch(t *testing.T) {
	client, _ := serve(t, http.StatusOK, list(nextLink("gt:1717180520.644859296")))

	page, err := client.Transfers(context.Background(), testAccount, 1711996520644859296)
	if err != nil {
		t.Fatal(err)
	}
	if !page.More || page.Last != 1717180520644859296 || len(page.Transactions) != 0 {
		t.Errorf("page = %+v", page)
	}
}

func TestTransfersRefusesWhatItCannotRead(t *testing.T) {
	const id = "0.0.7162784-1796402565-237310203"
	// later is a readable entry after the cursor.
	later := entry(id, "1796402576.772887104", "SUCCESS", 0, false, `[]`, tokenTransfers)
	tests := []struct {
		name   string
		status int
		body   string
	}{
		{"an error status", http.StatusTooManyRequests, list("null")},
		{"not JSON", http.StatusOK, `<html>`},
		{"no transactions", http.StatusOK, `{"links":{"next":null}}`},
		{"no links", http.StatusOK, `{"transactions":[]}`},
		{"a malformed consensus time", http.StatusOK, list("null", entry(id, "1796402576.77", "SUCCESS", 0, false, `[]`, `[]`))},
		{"a malformed transaction ID", http.StatusOK, list("null", entry("0.0.7162784@1796402565.237310203", "1796402576.772887104", "SUCCESS", 0, false, `[]`, `[]`))},
		{"no result", http.StatusOK, list("null", entry(id, "1796402576.772887104", "", 0, false, `[]`, `[]`))},
		{"no name", http.StatusOK, list("null", named(later, ""))},
		{"an empty name", http.StatusOK, list("null", named(later, `""`))},
		{"a name that is not a string", http.StatusOK, list("null", named(later, `null`))},
		{"no nonce", http.StatusOK, list("null", `{"transaction_id":"`+id+`","consensus_timestamp":"1796402576.772887104","result":"SUCCESS","name":"CRYPTOTRANSFER","scheduled":false,"memo_base64":""}`)},
		{"a negative nonce", http.StatusOK, list("null", entry(id, "1796402576.772887104", "SUCCESS", -1, false, `[]`, `[]`))},
		{"a nonce beyond an int32", http.StatusOK, list("null", entry(id, "1796402576.772887104", "SUCCESS", math.MaxInt32+1, false, `[]`, `[]`))},
		{"no memo", http.StatusOK, list("null", withMemo(later, ""))},
		{"a memo that is not a string", http.StatusOK, list("null", withMemo(later, `5`))},
		{"a memo that is not base64", http.StatusOK, list("null", withMemo(later, `"probono:grant"`))},
		// The reader looks at every entry before it leaves one out.
		{"a failed record's memo that is not base64", http.StatusOK,
			list("null", withMemo(entry(id, "1796402576.772887104", "SUCCESS_BUT_MISSING_EXPECTED_OPERATION", 0, false, `[]`, `[]`), `"%%%"`))},
		{"a failed record's empty name", http.StatusOK,
			list("null", named(entry(id, "1796402576.772887104", "SUCCESS_BUT_MISSING_EXPECTED_OPERATION", 0, false, `[]`, `[]`), `""`))},
		{"a fractional amount", http.StatusOK, list("null", entry(id, "1796402576.772887104", "SUCCESS", 0, false, `[{"account":"0.0.3","amount":1.5}]`, `[]`))},
		{"entries out of order", http.StatusOK, list("null", second, first)},
		{"an entry at the cursor", http.StatusOK, list("null", first)},
		{"a next link that is not a link", http.StatusOK, list(`"next"`, second)},
		{"a next link with an upper bound", http.StatusOK, list(nextLink("lt:1796402576.772887104"), second)},
		{"a next link with two bounds", http.StatusOK, list(nextLink("gt:1796402576.772887104&timestamp=lt:1796402580.000000000"), second)},
		{"a next link before the last entry", http.StatusOK, list(nextLink("gt:1796402142.467093339"), second)},
		{"an empty page whose next link stays at the cursor", http.StatusOK, list(nextLink("gt:1796402142.467093339"))},
		{"a full page whose next link skips entries", http.StatusOK, fullPage(nextLink("gt:1796402576.772887105"))},
	}
	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			client, _ := serve(t, test.status, test.body)
			// The cursor is the first entry's consensus time.
			if page, err := client.Transfers(context.Background(), testAccount, 1796402142467093339); err == nil {
				t.Fatalf("page = %+v, want an error", page)
			}
		})
	}
}

// fullPage renders pageSize entries after the first one, ending at
// 1796402576.772887104, with the given next link.
func fullPage(next string) string {
	entries := make([]string, 0, pageSize)
	for i := pageSize - 1; i >= 0; i-- {
		ts := FormatTimestamp(1796402576772887104 - int64(i))
		entries = append(entries, entry("0.0.7162784-1796402565-"+fmt.Sprintf("%09d", i), ts, "SUCCESS", 0, false, `[]`, `[]`))
	}
	return list(next, entries...)
}

func TestTransfersGoesOnAfterAFullPage(t *testing.T) {
	client, _ := serve(t, http.StatusOK, fullPage(testNext))
	page, err := client.Transfers(context.Background(), testAccount, 1796402142467093339)
	if err != nil {
		t.Fatal(err)
	}
	if !page.More || page.Last != 1796402576772887104 || len(page.Transactions) != pageSize {
		t.Errorf("page: more %v, last %d, %d transactions", page.More, page.Last, len(page.Transactions))
	}
}

func TestIngested(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/api/v1/blocks" || r.URL.Query().Get("order") != "desc" || r.URL.Query().Get("limit") != "1" {
			t.Errorf("request = %s", r.URL)
		}
		w.Write([]byte(`{"blocks":[{"number":43933259,"timestamp":{"from":"1796414317.218868104","to":"1796414319.018990104"}}],"links":{"next":null}}`))
	}))
	defer srv.Close()

	got, err := New(srv.URL, srv.Client(), testLag).Ingested(context.Background())
	if err != nil || got != 1796414319018990104 {
		t.Errorf("Ingested = %d, %v", got, err)
	}

	for _, body := range []string{`{"blocks":[]}`, `{"blocks":[{"timestamp":{"to":null}}]}`, `<html>`} {
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { w.Write([]byte(body)) }))
		if got, err := New(srv.URL, srv.Client(), testLag).Ingested(context.Background()); err == nil {
			t.Errorf("%s: Ingested = %d", body, got)
		}
		srv.Close()
	}
}

func TestTimestamps(t *testing.T) {
	for _, s := range []string{"0.000000001", "1796402576.772887104", "9223372035.999999999"} {
		ns, ok := ParseTimestamp(s)
		if !ok {
			t.Errorf("ParseTimestamp(%q) failed", s)
			continue
		}
		if got := FormatTimestamp(ns); got != s {
			t.Errorf("FormatTimestamp(ParseTimestamp(%q)) = %q", s, got)
		}
	}
	for _, s := range []string{"", "1796402576", "1796402576.77288710", "1796402576.7728871040", "-1.000000000", "9223372036.000000000", "17964025760.000000000", "1e9.000000000"} {
		if ns, ok := ParseTimestamp(s); ok {
			t.Errorf("ParseTimestamp(%q) = %d, want a failure", s, ns)
		}
	}
}

func TestTxID(t *testing.T) {
	tests := []struct {
		in, want string
	}{
		{"0.0.7162784-1796402565-237310203", "0.0.7162784-1796402565-237310203"},
		{"0.0.7162784-0001796402565-237310203", "0.0.7162784-1796402565-237310203"},
		{"0.0.7162784-0-000000000", "0.0.7162784-0-000000000"},
		{"0.0.7162784-0000-000000001", "0.0.7162784-0-000000001"},
		{"1.2.3-1796402565-237310203", "1.2.3-1796402565-237310203"},
		{"0.0.7162784@1796402565.237310203", ""},
		{"0.0.7162784-1796402565-23731020", ""},
		{"0.0.7162784-1796402565-2373102030", ""},
		{"0.0.7162784-12345678901234567890-237310203", ""},
		{"0.0.07162784-1796402565-237310203", ""},
		{"0.0.7162784-1796402565-237310203\n", ""},
		{" 0.0.7162784-1796402565-237310203", ""},
		{"0.0.7162784-1796402565-237310203-1", ""},
		{"", ""},
	}
	for _, test := range tests {
		if got, ok := TxID(test.in); got != test.want || ok != (test.want != "") {
			t.Errorf("TxID(%q) = %q, %v, want %q", test.in, got, ok, test.want)
		}
	}
}
