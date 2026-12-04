// Package payment reads a payment out of a ledger transfer.
package payment

import (
	"math"
	"strings"

	"github.com/zelenevn/probono/backend/indexer/internal/mirror"
)

// hbar is the asset ID x402 uses for the native coin.
const hbar = "0.0.0"

// Payment is one settled transfer from a payer to a payee. Every field comes
// from the ledger.
type Payment struct {
	// TxID is in the Mirror Node form, "shard.realm.num-seconds-nanos".
	TxID string
	// Consensus is the consensus time in nanoseconds since the epoch.
	Consensus int64
	Payer     string
	Payee     string
	// Asset is "0.0.0" for HBAR, otherwise a token ID.
	Asset string
	// Amount is in the asset's smallest unit.
	Amount int64
}

// From reads tx as a payment by payer in asset. It is one when another
// account paid the transaction's fee, the payer's balance in the asset goes
// down and exactly one other account goes up by the same amount.
//
// That is the shape of an x402 payment: the facilitator pays the network fee,
// so the payer's debit is the price and nothing else. A transfer the payer
// sent and paid the fee for itself, or one that splits the amount between
// several accounts, is not read as a payment. Without the first rule every
// fee the payer pays would read as an HBAR payment to the fee account.
func From(tx mirror.Transaction, payer, asset string) (Payment, bool) {
	// The account in the transaction ID paid its fee.
	if feePayer, _, _ := strings.Cut(tx.ID, "-"); feePayer == payer {
		return Payment{}, false
	}
	net := map[string]int64{}
	overflow := false
	add := func(account string, v int64) {
		sum := net[account] + v
		if (v > 0 && sum < net[account]) || (v < 0 && sum > net[account]) {
			overflow = true
		}
		net[account] = sum
	}
	if asset == hbar {
		for _, t := range tx.Transfers {
			add(t.Account, t.Amount)
		}
	} else {
		for _, t := range tx.TokenTransfers {
			if t.TokenID == asset {
				add(t.Account, t.Amount)
			}
		}
	}
	debit := net[payer]
	if overflow || debit >= 0 || debit == math.MinInt64 {
		return Payment{}, false
	}
	amount := -debit

	payee := ""
	for account, v := range net {
		if account == payer || v != amount {
			continue
		}
		if payee != "" {
			return Payment{}, false
		}
		payee = account
	}
	if payee == "" {
		return Payment{}, false
	}
	return Payment{
		TxID:      tx.ID,
		Consensus: tx.Consensus,
		Payer:     payer,
		Payee:     payee,
		Asset:     asset,
		Amount:    amount,
	}, true
}
