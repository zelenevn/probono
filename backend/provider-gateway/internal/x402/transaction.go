package x402

import (
	"errors"
	"time"

	hiero "github.com/hiero-ledger/hiero-sdk-go/v2/sdk"
)

// TransferID reads the ID and expiry from the bytes sent to the facilitator.
// The ID is available even if /settle never returns a response.
func (p Payload) TransferID() (string, time.Time, error) {
	invalid := errors.New("payment does not contain a valid Hedera transfer")
	_, encoded, err := transactionField(p.Payload)
	if err != nil {
		return "", time.Time{}, invalid
	}
	raw, err := decodeTransaction(encoded)
	if err != nil {
		return "", time.Time{}, invalid
	}
	tx, err := hiero.TransactionFromBytes(raw)
	if err != nil {
		return "", time.Time{}, invalid
	}
	transfer, ok := tx.(hiero.TransferTransaction)
	if !ok {
		return "", time.Time{}, invalid
	}
	id := transfer.GetTransactionID()
	duration := transfer.GetTransactionValidDuration()
	if id.AccountID == nil || id.ValidStart == nil || duration <= 0 || duration > 180*time.Second {
		return "", time.Time{}, invalid
	}
	return id.String(), id.ValidStart.Add(duration), nil
}
