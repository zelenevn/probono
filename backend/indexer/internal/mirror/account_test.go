package mirror

import (
	"context"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

const grantAccount = "0.0.11728969"

// The answers of the testnet Mirror Node for a grant account the policy
// signer opened, as it gave them on 2026-12-05.
const (
	liveAccount = `{"account":"0.0.11728969","alias":null,"auto_renew_period":7776000,"balance":{"balance":0,"timestamp":"1796390506.253854104",` +
		`"tokens":[{"token_id":"0.0.429274","balance":25000}]},"created_timestamp":"1796390506.253854104","decline_reward":false,"deleted":false,` +
		`"ethereum_nonce":0,"evm_address":"0x0000000000000000000000000000000000b2f849","expiry_timestamp":"1804166506.253854104",` +
		`"key":{"_type":"ProtobufEncoded","key":"32740a22122054570ecb63c3c761c02ce9f3ebd25910c0dc3fca6812647e4e1aa9e65596b3330a4e2a4c080112480a22122045b89e6a1c26829eb2d1fd2aebaa920896db14ba62e4d85a34683646a45320ed0a2212200b7b184c5c90d076a54365c606aef3efd2c701613d708a67ee2726d48a3a9a7a"},` +
		`"max_automatic_token_associations":1,"memo":"probono:grant:grant-bf5599b2d4d33f01","pending_reward":0,"receiver_sig_required":false,` +
		`"staked_account_id":null,"staked_node_id":null,"stake_period_start":null,"transactions":[],"links":{"next":null}}`
	liveCreation = `{"transactions":[{"batch_key":null,"bytes":null,"charged_tx_fee":145367952,"consensus_timestamp":"1796390506.253854104",` +
		`"entity_id":"0.0.11728969","high_volume":false,"high_volume_pricing_multiplier":0,"max_fee":"200000000","max_custom_fees":[],` +
		`"memo_base64":"cHJvYm9ubzpncmFudDpncmFudC1iZjU1OTliMmQ0ZDMzZjAxIGxhYjowLjAuMTE3Mjg5NjM=","name":"CRYPTOCREATEACCOUNT",` +
		`"nft_transfers":[],"node":"0.0.3","nonce":0,"parent_consensus_timestamp":null,"result":"SUCCESS","scheduled":false,` +
		`"staking_reward_transfers":[],"token_transfers":[],"transaction_hash":"1EJya+c80dU5VQTSviZBVIzQ0TsnWPeDEtx/PQB6f1XowgJFTqKafT//noCuRl3c",` +
		`"transaction_id":"0.0.11700642-1796390501-487525582","transfers":[{"account":"0.0.802","amount":145367952,"is_approval":false},` +
		`{"account":"0.0.11700642","amount":-145367952,"is_approval":false}],"valid_duration_seconds":"120","valid_start_timestamp":"1796390501.487525582"}],` +
		`"links":{"next":null}}`
	// noCreations is the answer for a time with no records.
	noCreations = `{"transactions":[],"links":{"next":null}}`
)

var liveOrigin = Origin{
	Account:      grantAccount,
	Memo:         "probono:grant:grant-bf5599b2d4d33f01",
	Created:      1796390506253854104,
	CreationTxID: "0.0.11700642-1796390501-487525582",
	Creator:      "0.0.11700642",
	CreationMemo: "probono:grant:grant-bf5599b2d4d33f01 lab:0.0.11728963",
}

type answer struct {
	status int
	body   string
}

var notFound = answer{http.StatusNotFound, `{"_status":{"messages":[{"message":"Not found"}]}}`}

// badID is the testnet Mirror Node's answer for an account number past the
// range it stores, such as 0.0.274877906944, which the schema allows. Such a
// number is not asked about; for an ID in the range, a 400 is no answer.
var badID = answer{http.StatusBadRequest, `{"_status":{"messages":[{"message":"Invalid parameter: idOrAliasOrEvmAddress"}]}}`}

// serveOrigin answers the account request with account and the transactions
// request with creation, and records the requests it gets, path and query as
// they were sent.
func serveOrigin(t *testing.T, account, creation answer) (*Client, *[]string) {
	t.Helper()
	var requests []string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		requests = append(requests, r.URL.EscapedPath()+"?"+r.URL.RawQuery)
		a := creation
		switch {
		case strings.HasPrefix(r.URL.Path, "/api/v1/accounts/"):
			a = account
		case r.URL.Path != "/api/v1/transactions":
			t.Errorf("path = %q", r.URL.Path)
		}
		w.WriteHeader(a.status)
		w.Write([]byte(a.body))
	}))
	t.Cleanup(srv.Close)
	return New(srv.URL+"/", srv.Client(), testLag), &requests
}

// edit replaces old, which must be in s, with new.
func edit(t *testing.T, s, old, new string) string {
	t.Helper()
	if !strings.Contains(s, old) {
		t.Fatalf("%q is not in the body", old)
	}
	return strings.Replace(s, old, new, 1)
}

func TestAccountOrigin(t *testing.T) {
	client, requests := serveOrigin(t, answer{http.StatusOK, liveAccount}, answer{http.StatusOK, liveCreation})

	origin, err := client.AccountOrigin(context.Background(), grantAccount)
	if err != nil {
		t.Fatal(err)
	}
	if origin != liveOrigin {
		t.Errorf("origin = %+v, want %+v", origin, liveOrigin)
	}
	want := []string{
		"/api/v1/accounts/0.0.11728969?transactions=false",
		// The creation time goes out as the Mirror Node wrote it.
		"/api/v1/transactions?timestamp=1796390506.253854104",
	}
	if strings.Join(*requests, " ") != strings.Join(want, " ") {
		t.Errorf("requests = %q, want %q", *requests, want)
	}
}

func TestAccountOriginOfAnUnknownAccount(t *testing.T) {
	// The largest parts the Mirror Node stores are still asked about.
	for _, account := range []string{grantAccount, "0.0.274877906943", "1023.65535.1"} {
		client, requests := serveOrigin(t, notFound, answer{http.StatusOK, liveCreation})
		origin, err := client.AccountOrigin(context.Background(), account)
		if !errors.Is(err, ErrNoAccount) {
			t.Fatalf("%s: AccountOrigin = %+v, %v, want ErrNoAccount", account, origin, err)
		}
		if len(*requests) != 1 {
			t.Errorf("%s: requests = %q, want only the account", account, *requests)
		}
	}
}

// An ID no account can have is no account, without asking. The Mirror Node
// would refuse it with a 400, which cannot be told from a 400 for any other
// cause, or read 40 digits as an EVM address and answer about whatever
// account has it. The answer would never change, and taken for no answer it
// would hold up the request feed for good.
func TestAccountOriginOfAnIDNoAccountCanHave(t *testing.T) {
	for _, account := range []string{
		"0.0.274877906944",
		"0.0.1234567890123456789012345678901234567890",
		"0.0.99999999999999999999",
		"0.65536.1",
		"1024.0.1",
		"0.0.1/../../transactions?x=",
		"0.0.011728969",
		"0.0.11728969-abcde",
		"",
	} {
		client, requests := serveOrigin(t, answer{http.StatusOK, liveAccount}, answer{http.StatusOK, liveCreation})
		origin, err := client.AccountOrigin(context.Background(), account)
		if !errors.Is(err, ErrNoAccount) {
			t.Errorf("%q: AccountOrigin = %+v, %v, want ErrNoAccount", account, origin, err)
		}
		if len(*requests) != 0 {
			t.Errorf("%q: requests = %q, want none", account, *requests)
		}
	}
}

// The Mirror Node finds an account by its alias or EVM address too, and then
// answers about that account. What it shows about another account shows
// nothing about who created this one: the origin says whose it is, and the
// creation of the other is not asked about.
func TestAccountOriginOfAnotherAccount(t *testing.T) {
	other := edit(t, liveAccount, `"account":"0.0.11728969"`, `"account":"0.0.7005788"`)
	client, requests := serveOrigin(t, answer{http.StatusOK, other}, answer{http.StatusOK, liveCreation})
	origin, err := client.AccountOrigin(context.Background(), grantAccount)
	if err != nil {
		t.Fatal(err)
	}
	if want := (Origin{Account: "0.0.7005788", Memo: liveOrigin.Memo, Created: liveOrigin.Created}); origin != want {
		t.Errorf("origin = %+v, want %+v", origin, want)
	}
	if len(*requests) != 1 {
		t.Errorf("requests = %q, want only the account", *requests)
	}
}

// Every account the Mirror Node gives a creation time has a record at that
// time. An empty list for it comes from a cluster that has not taken the
// record in yet, and is not the answer that nothing created the account.
func TestAccountOriginWithNoRecordAtItsCreation(t *testing.T) {
	client, requests := serveOrigin(t, answer{http.StatusOK, liveAccount}, answer{http.StatusOK, noCreations})
	origin, err := client.AccountOrigin(context.Background(), grantAccount)
	if !errors.Is(err, ErrNoCreationRecord) || errors.Is(err, ErrNoAccount) {
		t.Fatalf("AccountOrigin = %+v, %v, want ErrNoCreationRecord", origin, err)
	}
	if len(*requests) != 2 {
		t.Errorf("requests = %q, want the account and its creation", *requests)
	}
}

// What the account says is kept whether or not a transaction of its own
// created it.
func TestAccountOriginWithoutACreation(t *testing.T) {
	const childID = "0.0.2-1796214123-032490741"
	tests := []struct {
		name     string
		creation string
	}{
		{"a creation of another account", edit(t, liveCreation, `"entity_id":"0.0.11728969"`, `"entity_id":"0.0.11728970"`)},
		{"a record with no entity", edit(t, liveCreation, `"entity_id":"0.0.11728969"`, `"entity_id":null`)},
		{"a failed creation", edit(t, liveCreation, `"result":"SUCCESS"`, `"result":"INSUFFICIENT_PAYER_BALANCE"`)},
		{"another kind of transaction", edit(t, liveCreation, `"name":"CRYPTOCREATEACCOUNT"`, `"name":"CRYPTOTRANSFER"`)},
		// Shaped like the creation of 0.0.11700642 by a transfer to its alias.
		{"a child record", edit(t, edit(t, liveCreation, `"nonce":0`, `"nonce":1`), liveOrigin.CreationTxID, childID)},
		{"an executed scheduled creation", edit(t, liveCreation, `"scheduled":false`, `"scheduled":true`)},
	}
	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			client, _ := serveOrigin(t, answer{http.StatusOK, liveAccount}, answer{http.StatusOK, test.creation})
			origin, err := client.AccountOrigin(context.Background(), grantAccount)
			if err != nil {
				t.Fatal(err)
			}
			want := Origin{Account: grantAccount, Memo: liveOrigin.Memo, Created: liveOrigin.Created}
			if origin != want {
				t.Errorf("origin = %+v, want %+v", origin, want)
			}
		})
	}
}

// Mainnet's early accounts have no creation time on the Mirror Node.
func TestAccountOriginWithoutACreationTime(t *testing.T) {
	account := edit(t, liveAccount, `"created_timestamp":"1796390506.253854104"`, `"created_timestamp":null`)
	client, requests := serveOrigin(t, answer{http.StatusOK, account}, answer{http.StatusOK, liveCreation})
	origin, err := client.AccountOrigin(context.Background(), grantAccount)
	if err != nil {
		t.Fatal(err)
	}
	if want := (Origin{Account: grantAccount, Memo: liveOrigin.Memo}); origin != want {
		t.Errorf("origin = %+v, want %+v", origin, want)
	}
	if len(*requests) != 1 {
		t.Errorf("requests = %q, want only the account", *requests)
	}
}

func TestAccountOriginReadsNullsAndFlags(t *testing.T) {
	tests := []struct {
		name     string
		account  string
		creation string
		want     func(*Origin)
	}{
		{"a null account memo", edit(t, liveAccount, `"memo":"probono:grant:grant-bf5599b2d4d33f01"`, `"memo":null`), liveCreation,
			func(o *Origin) { o.Memo = "" }},
		{"an empty account memo", edit(t, liveAccount, `"memo":"probono:grant:grant-bf5599b2d4d33f01"`, `"memo":""`), liveCreation,
			func(o *Origin) { o.Memo = "" }},
		// Whether the account was deleted is not read.
		{"a deleted account", edit(t, liveAccount, `"deleted":false`, `"deleted":true`), liveCreation,
			func(o *Origin) {}},
		{"no deleted flag", edit(t, liveAccount, `"deleted":false,`, ``), liveCreation,
			func(o *Origin) {}},
		{"a null creation memo", liveAccount, edit(t, liveCreation, `"memo_base64":"cHJvYm9ubzpncmFudDpncmFudC1iZjU1OTliMmQ0ZDMzZjAxIGxhYjowLjAuMTE3Mjg5NjM="`, `"memo_base64":null`),
			func(o *Origin) { o.CreationMemo = "" }},
		{"an empty creation memo", liveAccount, edit(t, liveCreation, `"memo_base64":"cHJvYm9ubzpncmFudDpncmFudC1iZjU1OTliMmQ0ZDMzZjAxIGxhYjowLjAuMTE3Mjg5NjM="`, `"memo_base64":""`),
			func(o *Origin) { o.CreationMemo = "" }},
		{"another record at the time", liveAccount, edit(t, liveCreation, `"transactions":[`, `"transactions":[{"consensus_timestamp":"1796390506.253854104",`+
			`"entity_id":null,"memo_base64":null,"name":"CRYPTOTRANSFER","nonce":1,"result":"SUCCESS","scheduled":false,"transaction_id":"0.0.2-1796390501-000000001"},`),
			func(o *Origin) {}},
	}
	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			client, _ := serveOrigin(t, answer{http.StatusOK, test.account}, answer{http.StatusOK, test.creation})
			origin, err := client.AccountOrigin(context.Background(), grantAccount)
			if err != nil {
				t.Fatal(err)
			}
			want := liveOrigin
			test.want(&want)
			if origin != want {
				t.Errorf("origin = %+v, want %+v", origin, want)
			}
		})
	}
}

// An answer that cannot be read fails the call and is never taken for an
// account that does not exist or a creation not on record. So is a status
// other than 200 and 404: a 400 for an ID in the range the Mirror Node
// stores can come from anything between, a proxy, say.
func TestAccountOriginRefusesWhatItCannotRead(t *testing.T) {
	ok := func(body string) answer { return answer{http.StatusOK, body} }
	live, creation := ok(liveAccount), ok(liveCreation)
	liveEntry := strings.TrimSuffix(strings.TrimPrefix(liveCreation, `{"transactions":[`), `],"links":{"next":null}}`)
	tests := []struct {
		name              string
		account, creation answer
	}{
		{"an error status for the account", answer{http.StatusInternalServerError, `{}`}, creation},
		{"too many requests for the account", answer{http.StatusTooManyRequests, `{}`}, creation},
		{"a bad request for the account", badID, creation},
		{"an error status for the creation", live, answer{http.StatusInternalServerError, `{}`}},
		{"no creation records", live, notFound},
		{"a bad request for the creation", live, badID},
		{"an account that is not JSON", ok(`<html>`), creation},
		{"an account that is not an object", ok(`[]`), creation},
		{"an empty account", ok(`{}`), creation},
		{"a null account", ok(`null`), creation},
		{"no account", ok(edit(t, liveAccount, `"account":"0.0.11728969",`, ``)), creation},
		{"an account that is not an ID", ok(edit(t, liveAccount, `"account":"0.0.11728969"`, `"account":"0x0000000000000000000000000000000000b2f849"`)), creation},
		{"no account memo", ok(edit(t, liveAccount, `"memo":"probono:grant:grant-bf5599b2d4d33f01",`, ``)), creation},
		{"an account memo that is not a string", ok(edit(t, liveAccount, `"memo":"probono:grant:grant-bf5599b2d4d33f01"`, `"memo":1`)), creation},
		{"no creation time", ok(edit(t, liveAccount, `"created_timestamp":"1796390506.253854104",`, ``)), creation},
		{"a malformed creation time", ok(edit(t, liveAccount, `"created_timestamp":"1796390506.253854104"`, `"created_timestamp":"1796390506.25"`)), creation},
		{"a creation time that is a number", ok(edit(t, liveAccount, `"created_timestamp":"1796390506.253854104"`, `"created_timestamp":1796390506.253854104`)), creation},
		{"creation records that are not JSON", live, ok(`<html>`)},
		{"no creation list", live, ok(`{"links":{"next":null}}`)},
		{"a null creation list", live, ok(`{"transactions":null,"links":{"next":null}}`)},
		{"a record at another time", live, ok(edit(t, liveCreation, `"consensus_timestamp":"1796390506.253854104"`, `"consensus_timestamp":"1796390506.253854105"`))},
		{"a record with no time", live, ok(edit(t, liveCreation, `"consensus_timestamp":"1796390506.253854104",`, ``))},
		{"a malformed transaction ID", live, ok(edit(t, liveCreation, `"transaction_id":"0.0.11700642-1796390501-487525582"`, `"transaction_id":"0.0.11700642@1796390501.487525582"`))},
		{"no name", live, ok(edit(t, liveCreation, `"name":"CRYPTOCREATEACCOUNT",`, ``))},
		{"no result", live, ok(edit(t, liveCreation, `"result":"SUCCESS",`, ``))},
		{"no nonce", live, ok(edit(t, liveCreation, `"nonce":0,`, ``))},
		{"a null nonce", live, ok(edit(t, liveCreation, `"nonce":0`, `"nonce":null`))},
		{"no scheduled flag", live, ok(edit(t, liveCreation, `"scheduled":false,`, ``))},
		{"no entity", live, ok(edit(t, liveCreation, `"entity_id":"0.0.11728969",`, ``))},
		{"an entity that is not a string", live, ok(edit(t, liveCreation, `"entity_id":"0.0.11728969"`, `"entity_id":11728969`))},
		{"no creation memo", live, ok(edit(t, liveCreation, `"memo_base64":"cHJvYm9ubzpncmFudDpncmFudC1iZjU1OTliMmQ0ZDMzZjAxIGxhYjowLjAuMTE3Mjg5NjM=",`, ``))},
		{"a creation memo that is not base64", live, ok(edit(t, liveCreation, `"memo_base64":"cHJvYm9ubzpncmFudDpncmFudC1iZjU1OTliMmQ0ZDMzZjAxIGxhYjowLjAuMTE3Mjg5NjM="`, `"memo_base64":"probono:grant"`))},
		{"two creations", live, ok(`{"transactions":[` + liveEntry + `,` + liveEntry + `],"links":{"next":null}}`)},
	}
	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			client, _ := serveOrigin(t, test.account, test.creation)
			origin, err := client.AccountOrigin(context.Background(), grantAccount)
			if err == nil {
				t.Fatalf("origin = %+v, want an error", origin)
			}
			if errors.Is(err, ErrNoAccount) || errors.Is(err, ErrNoCreationRecord) {
				t.Errorf("err = %v, want something other than ErrNoAccount or ErrNoCreationRecord", err)
			}
		})
	}
}
