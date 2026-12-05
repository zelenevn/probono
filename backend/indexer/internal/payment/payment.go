// Package payment holds a payment as the indexer serves it.
package payment

// Payment is one payment out of a grant's account: a transfer whose fee the
// facilitator paid, in which the grant account's debit went whole to one
// payee. Payments are not stored; the store selects them from the grant
// accounts' transfers (package transfer) when they are read. Every field
// comes from the ledger.
type Payment struct {
	// TxID is in the Mirror Node form, "shard.realm.num-seconds-nanos".
	TxID string
	// Consensus is the consensus time in nanoseconds since the epoch.
	Consensus int64
	// Payer is the grant's account.
	Payer string
	Payee string
	// Asset is "0.0.0" for HBAR, otherwise a token ID.
	Asset string
	// Amount is in the asset's smallest unit.
	Amount int64
}
