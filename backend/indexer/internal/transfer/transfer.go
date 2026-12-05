// Package transfer reads what a ledger record did to one account: how much
// it moved in one asset, who paid its fee and what the other accounts got.
package transfer

import (
	"math"
	"slices"
	"strings"

	"github.com/zelenevn/probono/backend/indexer/internal/mirror"
)

// hbar is the asset ID x402 uses for the native coin.
const hbar = "0.0.0"

// Movement is one account's net change in a transfer, in the asset's
// smallest unit.
type Movement struct {
	Account string
	Amount  int64
}

// Transfer is one record that moved an account's balance in an asset,
// whatever its type. Every field comes from the ledger.
type Transfer struct {
	// Account is the account the transfer was read for: a grant's account.
	Account string
	// TxID is in the Mirror Node form, "shard.realm.num-seconds-nanos". A
	// child record has its parent's.
	TxID string
	// Consensus is the consensus time in nanoseconds since the epoch. It
	// names the record, where TxID may not.
	Consensus int64
	// Type is the Mirror Node's name for the kind of transaction, such as
	// CRYPTOTRANSFER.
	Type string
	// Nonce is 0 for a transaction and counts up from 1 for its child
	// records.
	Nonce int64
	// FeePayer is the account in TxID: the one that paid the fee, of the
	// parent transaction for a child record.
	FeePayer string
	// Asset is "0.0.0" for HBAR, otherwise a token ID.
	Asset string
	// Amount is Account's net change in Asset: negative for a debit, never 0.
	Amount int64
	// Memo is the transaction memo.
	Memo string
	// Others are the net changes of every other account in Asset, none 0,
	// ordered by account ID as text.
	Others []Movement
}

// From reads what tx did to account in asset; false when it did not change
// the account's balance in the asset.
//
// Each account's entries in the asset are summed: the net change is what
// the transfer did, however the ledger split it. HBAR entries include the
// network fee, so the fee payer's HBAR movement is its fee as well.
//
// A record of any type, a child record too, is read alike: what makes a
// transfer is that the account's balance moved. A record that did not move
// it, such as a token association, is none.
func From(tx mirror.Transaction, account, asset string) (Transfer, bool) {
	net, ok := nets(tx, asset)
	if !ok || net[account] == 0 {
		return Transfer{}, false
	}
	others := make([]Movement, 0, len(net)-1)
	for other, amount := range net {
		if other != account && amount != 0 {
			others = append(others, Movement{Account: other, Amount: amount})
		}
	}
	slices.SortFunc(others, func(a, b Movement) int { return strings.Compare(a.Account, b.Account) })
	// The account in the transaction ID paid its fee.
	feePayer, _, _ := strings.Cut(tx.ID, "-")
	return Transfer{
		Account:   account,
		TxID:      tx.ID,
		Consensus: tx.Consensus,
		Type:      tx.Type,
		Nonce:     tx.Nonce,
		FeePayer:  feePayer,
		Asset:     asset,
		Amount:    net[account],
		Memo:      tx.Memo,
		Others:    others,
	}, true
}

// nets sums each account's entries in asset; false when a sum does not fit
// in an int64 or is math.MinInt64. The ledger holds no such amount, and a
// payment's price is the negation of a debit, which every amount kept must
// allow.
func nets(tx mirror.Transaction, asset string) (map[string]int64, bool) {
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
	if overflow {
		return nil, false
	}
	for _, v := range net {
		if v == math.MinInt64 {
			return nil, false
		}
	}
	return net, true
}
