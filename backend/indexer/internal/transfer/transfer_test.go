package transfer

import (
	"math"
	"reflect"
	"testing"

	"github.com/zelenevn/probono/backend/indexer/internal/mirror"
)

const (
	grant       = "0.0.11728969"
	operator    = "0.0.11700642"
	donor       = "0.0.11669075"
	donor2      = "0.0.11733815"
	payee       = "0.0.11716993"
	facilitator = "0.0.7162784"
	feeAccount  = "0.0.802"
	usdc        = "0.0.429274"
	consensus   = int64(1796402576772887104)
)

// x402Fee is what the facilitator pays for an x402 transfer.
var x402Fee = []mirror.Transfer{{Account: feeAccount, Amount: 416367}, {Account: facilitator, Amount: -416367}}

// tx is a CRYPTOTRANSFER whose fee feePayer paid; it pays the fee in HBAR
// unless hbar already holds the transaction's HBAR entries.
func tx(feePayer string, hbar []mirror.Transfer, tokens ...mirror.TokenTransfer) mirror.Transaction {
	if hbar == nil {
		hbar = []mirror.Transfer{{Account: feeAccount, Amount: 2076683}, {Account: feePayer, Amount: -2076683}}
	}
	return mirror.Transaction{
		ID: feePayer + "-1796402565-237310203", Consensus: consensus, Type: "CRYPTOTRANSFER",
		Transfers: hbar, TokenTransfers: tokens,
	}
}

func usdcTo(account string, amount int64) mirror.TokenTransfer {
	return mirror.TokenTransfer{TokenID: usdc, Account: account, Amount: amount}
}

// read is the Transfer From returns for the grant account in USDC.
func read(feePayer string, amount int64, others ...Movement) Transfer {
	return Transfer{
		Account: grant, TxID: feePayer + "-1796402565-237310203", Consensus: consensus, Type: "CRYPTOTRANSFER",
		FeePayer: feePayer, Asset: usdc, Amount: amount, Others: others,
	}
}

func TestFrom(t *testing.T) {
	tests := []struct {
		name  string
		tx    mirror.Transaction
		asset string
		want  Transfer
		ok    bool
	}{
		{
			// Shaped like the live credits to grant-bf5599b2d4d33f01.
			name: "a credit from a donor", asset: usdc,
			tx:   tx(operator, nil, usdcTo(operator, -10000), usdcTo(grant, 10000)),
			want: read(operator, 10000, Movement{operator, -10000}), ok: true,
		},
		{
			name: "a payment through the facilitator", asset: usdc,
			tx:   tx(facilitator, x402Fee, usdcTo(payee, 10000), usdcTo(grant, -10000)),
			want: read(facilitator, -10000, Movement{payee, 10000}), ok: true,
		},
		{
			// The same movement as a payment; only the fee payer tells them
			// apart.
			name: "the operator's refund to one donor", asset: usdc,
			tx:   tx(operator, nil, usdcTo(grant, -10000), usdcTo(donor, 10000)),
			want: read(operator, -10000, Movement{donor, 10000}), ok: true,
		},
		{
			name: "a refund to two donors", asset: usdc,
			tx:   tx(operator, nil, usdcTo(grant, -25000), usdcTo(donor2, 15000), usdcTo(donor, 10000)),
			want: read(operator, -25000, Movement{donor, 10000}, Movement{donor2, 15000}), ok: true,
		},
		{
			// The fee is an HBAR movement like any other.
			name: "HBAR", asset: hbar,
			tx: tx(facilitator, append([]mirror.Transfer{{Account: grant, Amount: -15000000}, {Account: payee, Amount: 15000000}}, x402Fee...)),
			want: Transfer{
				Account: grant, TxID: facilitator + "-1796402565-237310203", Consensus: consensus, Type: "CRYPTOTRANSFER",
				FeePayer: facilitator, Asset: hbar, Amount: -15000000,
				Others: []Movement{{payee, 15000000}, {facilitator, -416367}, {feeAccount, 416367}},
			},
			ok: true,
		},
		{name: "a token transfer read for HBAR", asset: hbar, tx: tx(facilitator, x402Fee, usdcTo(payee, 10000), usdcTo(grant, -10000))},
		{
			name: "an HBAR transfer read for a token", asset: usdc,
			tx: tx(facilitator, append([]mirror.Transfer{{Account: grant, Amount: -15000000}, {Account: payee, Amount: 15000000}}, x402Fee...)),
		},
		{
			name: "another token is left out", asset: usdc,
			tx: tx(facilitator, x402Fee,
				mirror.TokenTransfer{TokenID: "0.0.5555", Account: grant, Amount: -7},
				mirror.TokenTransfer{TokenID: "0.0.5555", Account: donor, Amount: 7},
				usdcTo(payee, 10000), usdcTo(grant, -10000)),
			want: read(facilitator, -10000, Movement{payee, 10000}), ok: true,
		},
		{
			name: "only another token", asset: usdc,
			tx: tx(facilitator, x402Fee,
				mirror.TokenTransfer{TokenID: "0.0.5555", Account: grant, Amount: -10000},
				mirror.TokenTransfer{TokenID: "0.0.5555", Account: payee, Amount: 10000}),
		},
		{
			name: "the account's entries cancel out", asset: usdc,
			tx: tx(operator, nil, usdcTo(grant, 10000), usdcTo(operator, -10000), usdcTo(grant, -10000), usdcTo(donor, 10000)),
		},
		{name: "the account is not in the transfer", asset: usdc, tx: tx(operator, nil, usdcTo(operator, -10000), usdcTo(donor, 10000))},
		{name: "no transfers", asset: usdc, tx: tx(operator, []mirror.Transfer{})},
		{
			// An account whose entries cancel out did not take part.
			name: "an account passing the amount on is left out", asset: usdc,
			tx:   tx(facilitator, x402Fee, usdcTo(grant, -10000), usdcTo(donor, 10000), usdcTo(donor, -10000), usdcTo(payee, 10000)),
			want: read(facilitator, -10000, Movement{payee, 10000}), ok: true,
		},
		{
			name: "entries for one account are summed", asset: usdc,
			tx: tx(facilitator, x402Fee,
				usdcTo(grant, -6000), usdcTo(payee, 4000), usdcTo(grant, -4000), usdcTo(payee, 6000), usdcTo(donor, 1), usdcTo(grant, -1)),
			want: read(facilitator, -10001, Movement{donor, 1}, Movement{payee, 10000}), ok: true,
		},
		{
			name: "a sum that overflows", asset: usdc,
			tx: tx(facilitator, x402Fee, usdcTo(grant, math.MinInt64), usdcTo(grant, -1), usdcTo(payee, math.MaxInt64)),
		},
		{
			name: "another account's sum that overflows", asset: usdc,
			tx: tx(facilitator, x402Fee, usdcTo(grant, -10000), usdcTo(payee, math.MaxInt64), usdcTo(payee, 1)),
		},
		{
			// Its negation does not fit in an int64.
			name: "a sum of math.MinInt64", asset: usdc,
			tx: tx(facilitator, x402Fee, usdcTo(grant, math.MinInt64+1), usdcTo(grant, -1), usdcTo(payee, math.MaxInt64)),
		},
	}
	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			got, ok := From(test.tx, grant, test.asset)
			if ok != test.ok || !reflect.DeepEqual(got, test.want) {
				t.Fatalf("From = %+v, %v; want %+v, %v", got, ok, test.want, test.ok)
			}
		})
	}
}

// A record of another type, or a child record, is a transfer like any other
// when it moved the account, and keeps its type and nonce; one that did not
// is none.
func TestFromReadsEveryRecord(t *testing.T) {
	// A transfer through the token's ERC-20 facade: the contract call's
	// child record, under the call's transaction ID, one nanosecond after
	// it.
	child := tx(facilitator, []mirror.Transfer{}, usdcTo(grant, -10000), usdcTo(payee, 10000))
	child.Nonce, child.Consensus = 1, consensus+1
	want := read(facilitator, -10000, Movement{payee, 10000})
	want.Nonce, want.Consensus = 1, consensus+1
	if got, ok := From(child, grant, usdc); !ok || !reflect.DeepEqual(got, want) {
		t.Errorf("child record: From = %+v, %v; want %+v", got, ok, want)
	}

	airdrop := tx(operator, nil, usdcTo(operator, -10000), usdcTo(grant, 10000))
	airdrop.Type = "TOKENAIRDROP"
	want = read(operator, 10000, Movement{operator, -10000})
	want.Type = "TOKENAIRDROP"
	if got, ok := From(airdrop, grant, usdc); !ok || !reflect.DeepEqual(got, want) {
		t.Errorf("airdrop: From = %+v, %v; want %+v", got, ok, want)
	}

	// The operator associates the grant's account with the token: a fee,
	// no USDC.
	associate := tx(operator, nil)
	associate.Type = "TOKENASSOCIATE"
	if got, ok := From(associate, grant, usdc); ok {
		t.Errorf("token association: From = %+v, want none", got)
	}
}

func TestFromKeepsTheMemo(t *testing.T) {
	in := tx(operator, nil, usdcTo(grant, -10000), usdcTo(donor, 10000))
	in.Memo = "probono:refund:grant-bf5599b2d4d33f01"
	got, ok := From(in, grant, usdc)
	if !ok || got.Memo != in.Memo {
		t.Fatalf("From = %+v, %v; want the memo %q", got, ok, in.Memo)
	}
}

// Others are in the same order however the ledger lists the entries.
func TestFromOrdersOthers(t *testing.T) {
	entries := []mirror.TokenTransfer{usdcTo(grant, -6), usdcTo("0.0.9", 1), usdcTo("0.0.10", 2), usdcTo(donor, 3)}
	want := []Movement{{"0.0.10", 2}, {donor, 3}, {"0.0.9", 1}}
	for i := range entries {
		rotated := append(append([]mirror.TokenTransfer{}, entries[i:]...), entries[:i]...)
		got, ok := From(tx(operator, nil, rotated...), grant, usdc)
		if !ok || !reflect.DeepEqual(got.Others, want) {
			t.Errorf("rotation %d: Others = %+v, %v; want %+v", i, got.Others, ok, want)
		}
	}
}
