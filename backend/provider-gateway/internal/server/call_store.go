package server

import (
	"crypto/sha256"
	"encoding/binary"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"time"

	"github.com/zelenevn/probono/backend/provider-gateway/internal/upstream"
	"github.com/zelenevn/probono/backend/provider-gateway/internal/x402"
	bolt "go.etcd.io/bbolt"
)

const (
	callPrepared = "prepared"
	callPending  = "payment_pending"
	callPaid     = "paid"
	callDone     = "done"
	callRejected = "payment_rejected"
)

var (
	callsBucket    = []byte("calls")
	workBucket     = []byte("work")
	paymentsBucket = []byte("transactions")
)

type completionCall struct {
	PaymentFingerprint string
	State              string
	RequestHash        [sha256.Size]byte
	Transaction        string
	Expires            time.Time
	NotBefore          time.Time
	NextAttempt        time.Time
	Requirements       x402.Requirements
	Payment            *x402.Payload
	Payer              string
	Model              string
	Request            []byte
	Forwarded          []byte
	Response           upstream.Result
}

func completionKey(network, transaction string) [sha256.Size]byte {
	return sha256.Sum256([]byte("payment/" + network + "/" + transaction))
}

type callStore struct {
	db *bolt.DB
}

func openCallStore(path string) (*callStore, error) {
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		return nil, err
	}
	db, err := bolt.Open(path, 0o600, &bolt.Options{Timeout: time.Second})
	if err != nil {
		return nil, err
	}
	err = db.Update(func(tx *bolt.Tx) error {
		for _, name := range [][]byte{callsBucket, workBucket, paymentsBucket} {
			if _, err := tx.CreateBucketIfNotExists(name); err != nil {
				return err
			}
		}
		return nil
	})
	if err != nil {
		db.Close()
		return nil, err
	}
	return &callStore{db: db}, nil
}

func (s *callStore) get(key [sha256.Size]byte) (*completionCall, error) {
	var call *completionCall
	err := s.db.View(func(tx *bolt.Tx) error {
		raw := tx.Bucket(callsBucket).Get(key[:])
		if raw == nil {
			return nil
		}
		return json.Unmarshal(raw, &call)
	})
	return call, err
}

type callAdmission int

const (
	callCreated callAdmission = iota
	callExists
	paymentUsed
)

func (s *callStore) create(key [sha256.Size]byte, call *completionCall) (callAdmission, error) {
	admission := callCreated
	err := s.db.Update(func(tx *bolt.Tx) error {
		if tx.Bucket(callsBucket).Get(key[:]) != nil {
			admission = callExists
			return nil
		}
		claimed, err := reservePayment(tx, call.Requirements.Network, call.Transaction)
		if err != nil {
			return err
		}
		if !claimed {
			admission = paymentUsed
			return nil
		}
		return putCall(tx, key, call)
	})
	return admission, err
}

// The transaction index also contains reservations made by older gateways.
func reservePayment(tx *bolt.Tx, network, id string) (bool, error) {
	payments := tx.Bucket(paymentsBucket)
	key := []byte(network + "/" + id)
	if payments.Get(key) != nil {
		return false, nil
	}
	return true, payments.Put(key, []byte{1})
}

func (s *callStore) save(key [sha256.Size]byte, call *completionCall) error {
	return s.db.Update(func(tx *bolt.Tx) error {
		return putCall(tx, key, call)
	})
}

func putCall(tx *bolt.Tx, key [sha256.Size]byte, call *completionCall) error {
	raw, err := json.Marshal(call)
	if err != nil {
		return err
	}
	if err := tx.Bucket(callsBucket).Put(key[:], raw); err != nil {
		return err
	}
	work := tx.Bucket(workBucket)
	switch call.State {
	case callDone, callRejected:
		return work.Delete(key[:])
	default:
		var due [8]byte
		if !call.NextAttempt.IsZero() {
			binary.BigEndian.PutUint64(due[:], uint64(call.NextAttempt.UnixNano()))
		}
		return work.Put(key[:], due[:])
	}
}

func (s *callStore) unfinished(now time.Time) ([][sha256.Size]byte, error) {
	var keys [][sha256.Size]byte
	err := s.db.View(func(tx *bolt.Tx) error {
		return tx.Bucket(workBucket).ForEach(func(k, due []byte) error {
			if len(k) != sha256.Size || len(due) != 8 {
				return fmt.Errorf("completion store contains a malformed work entry")
			}
			if int64(binary.BigEndian.Uint64(due)) <= now.UnixNano() {
				keys = append(keys, [sha256.Size]byte(k))
			}
			return nil
		})
	})
	return keys, err
}
