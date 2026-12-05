package payment

import (
	"math"
	"testing"

	"github.com/zelenevn/probono/backend/indexer/internal/mirror"
)

const (
	payer       = "0.0.11669075"
	payee       = "0.0.11716993"
	facilitator = "0.0.7162784"
	feeAccount  = "0.0.802"
	usdc        = "0.0.429274"
	txID        = "0.0.7162784-1796402565-237310203"
	consensus   = int64(1796402576772887104)
)

// x402Fee is what the facilitator pays for an x402 transfer.
var x402Fee = []mirror.Transfer{{Account: feeAccount, Amount: 416367}, {Account: facilitator, Amount: -416367}}

func tx(transfers []mirror.Transfer, tokens []mirror.TokenTransfer) mirror.Transaction {
	return mirror.Transaction{ID: txID, Consensus: consensus, Transfers: transfers, TokenTransfers: tokens}
}

// ownTx is a transaction the payer sent and paid the fee for. hbar is added
// to the fee, which goes to the fee account.
func ownTx(hbar []mirror.Transfer, tokens []mirror.TokenTransfer) mirror.Transaction {
	fee := []mirror.Transfer{{Account: payer, Amount: -2041092}, {Account: feeAccount, Amount: 2041092}}
	return mirror.Transaction{ID: payer + "-1796375104-992618021", Consensus: consensus, Transfers: append(fee, hbar...), TokenTransfers: tokens}
}

func TestFrom(t *testing.T) {
	hbarPayment := append([]mirror.Transfer{{Account: payer, Amount: -15000000}, {Account: payee, Amount: 15000000}}, x402Fee...)
	usdcPayment := []mirror.TokenTransfer{
		{TokenID: usdc, Account: payee, Amount: 10000},
		{TokenID: usdc, Account: payer, Amount: -10000},
	}

	tests := []struct {
		name  string
		tx    mirror.Transaction
		asset string
		want  Payment
		ok    bool
	}{
		{
			name: "HBAR through a facilitator", tx: tx(hbarPayment, nil), asset: hbar,
			want: Payment{TxID: txID, Consensus: consensus, Payer: payer, Payee: payee, Asset: hbar, Amount: 15000000}, ok: true,
		},
		{
			name: "token through a facilitator", tx: tx(x402Fee, usdcPayment), asset: usdc,
			want: Payment{TxID: txID, Consensus: consensus, Payer: payer, Payee: payee, Asset: usdc, Amount: 10000}, ok: true,
		},
		{name: "token transfer is not an HBAR payment", tx: tx(x402Fee, usdcPayment), asset: hbar},
		{name: "HBAR transfer is not a token payment", tx: tx(hbarPayment, nil), asset: usdc},
		{
			name: "another token", asset: usdc,
			tx: tx(x402Fee, []mirror.TokenTransfer{
				{TokenID: "0.0.5555", Account: payee, Amount: 10000},
				{TokenID: "0.0.5555", Account: payer, Amount: -10000},
			}),
		},
		{
			name: "the account is paid, not paying", asset: usdc,
			tx: tx(x402Fee, []mirror.TokenTransfer{
				{TokenID: usdc, Account: payer, Amount: 10000},
				{TokenID: usdc, Account: "0.0.999", Amount: -10000},
			}),
		},
		{
			name: "the payer pays its own HBAR fee", asset: hbar,
			tx: tx([]mirror.Transfer{
				{Account: payer, Amount: -15416367}, {Account: payee, Amount: 15000000}, {Account: feeAccount, Amount: 416367},
			}, nil),
		},
		// A transfer the payer sent itself: its fee is all the HBAR it moves,
		// to one account, which would otherwise read as a payment.
		{name: "the payer's own fee", tx: ownTx(nil, usdcPayment), asset: hbar},
		{name: "a token transfer the payer sent itself", tx: ownTx(nil, usdcPayment), asset: usdc},
		{
			name: "the amount is split between two accounts", asset: usdc,
			tx: tx(x402Fee, []mirror.TokenTransfer{
				{TokenID: usdc, Account: payer, Amount: -10000},
				{TokenID: usdc, Account: payee, Amount: 6000},
				{TokenID: usdc, Account: "0.0.999", Amount: 4000},
			}),
		},
		{
			name: "two accounts receive the full amount", asset: usdc,
			tx: tx(x402Fee, []mirror.TokenTransfer{
				{TokenID: usdc, Account: payer, Amount: -10000},
				{TokenID: usdc, Account: "0.0.998", Amount: -10000},
				{TokenID: usdc, Account: payee, Amount: 10000},
				{TokenID: usdc, Account: "0.0.999", Amount: 10000},
			}),
		},
		{
			name: "entries for one account are summed", asset: usdc,
			tx: tx(x402Fee, []mirror.TokenTransfer{
				{TokenID: usdc, Account: payer, Amount: -6000},
				{TokenID: usdc, Account: payer, Amount: -4000},
				{TokenID: usdc, Account: payee, Amount: 10000},
			}),
			want: Payment{TxID: txID, Consensus: consensus, Payer: payer, Payee: payee, Asset: usdc, Amount: 10000}, ok: true,
		},
		{
			name: "a sum that overflows", asset: usdc,
			tx: tx(nil, []mirror.TokenTransfer{
				{TokenID: usdc, Account: payer, Amount: math.MinInt64},
				{TokenID: usdc, Account: payer, Amount: -1},
				{TokenID: usdc, Account: payee, Amount: math.MaxInt64},
			}),
		},
		{name: "no transfers", tx: tx(nil, nil), asset: usdc},
	}
	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			got, ok := From(test.tx, payer, test.asset)
			if ok != test.ok || got != test.want {
				t.Fatalf("From = %+v, %v; want %+v, %v", got, ok, test.want, test.ok)
			}
		})
	}
}
