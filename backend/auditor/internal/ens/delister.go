package ens

import (
	"context"
	"crypto/ecdsa"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"math/big"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"time"

	"github.com/ethereum/go-ethereum/common"
	"github.com/ethereum/go-ethereum/common/hexutil"
	"github.com/ethereum/go-ethereum/core/types"
	"github.com/ethereum/go-ethereum/crypto"
	"github.com/ethereum/go-ethereum/rpc"

	"github.com/zelenevn/probono/backend/auditor/internal/delist"
)

// ActionName is the delisting action's name in the database and in
// GET /providers.
const ActionName = "ens"

// Transactions keeps the hash of the transaction a delisting has in flight,
// so there is never more than one per provider. The hash is saved before
// the transaction is sent.
type Transactions interface {
	ActionTx(ctx context.Context, provider, action string) (hash string, sentAt time.Time, err error)
	SaveActionTx(ctx context.Context, provider, action, hash string) error
	ClearActionTx(ctx context.Context, provider, action string) error
}

type Options struct {
	// RPCURL is a Sepolia JSON-RPC endpoint. It may hold an API key: it is
	// kept out of errors and logs.
	RPCURL string
	// UniversalResolver is the Universal Resolver's address.
	UniversalResolver string
	// Key is the auditor's ENS private key: 64 hex characters, with or
	// without 0x.
	Key          string
	Transactions Transactions
	Log          *slog.Logger
	// HTTP is the client for the RPC; http.DefaultClient when nil.
	HTTP *http.Client
	// ReceiptWait is how long one try waits for a sent transaction to be
	// mined before it gives the turn back: 20 s when zero. ReceiptPoll is
	// how often it asks: 2 s when zero.
	ReceiptWait time.Duration
	ReceiptPoll time.Duration
	// ForgetAfter is how long a transaction the RPC does not know is still
	// waited for before another may be sent: 15 min when zero.
	ForgetAfter time.Duration
}

// Delister sets status=delisted on a provider's ENS name. It implements
// delist.Delister and delist.Slow.
type Delister struct {
	rpc      *rpc.Client
	rpcURL   string
	rpcHost  string
	resolver common.Address // the Universal Resolver
	key      *ecdsa.PrivateKey
	address  common.Address
	txs      Transactions
	log      *slog.Logger

	receiptWait time.Duration
	receiptPoll time.Duration
	forgetAfter time.Duration

	mu sync.Mutex
	// sepolia is set once the RPC has said it serves Sepolia.
	sepolia bool
}

// ParseKey reads a private key given as 64 hex characters, with or without
// 0x. Its error never repeats the text.
func ParseKey(text string) (*ecdsa.PrivateKey, error) {
	key, err := crypto.HexToECDSA(strings.TrimPrefix(strings.TrimSpace(text), "0x"))
	if err != nil {
		return nil, errors.New("ens: the private key is not a secp256k1 key of 64 hex characters")
	}
	return key, nil
}

// New returns a delister. It talks to nobody yet: call CheckChain before
// the auditor starts.
func New(opt Options) (*Delister, error) {
	key, err := ParseKey(opt.Key)
	if err != nil {
		return nil, err
	}
	if !common.IsHexAddress(opt.UniversalResolver) {
		return nil, errors.New("ens: the Universal Resolver is not an address")
	}
	parsed, err := url.Parse(opt.RPCURL)
	if err != nil || parsed.Host == "" {
		return nil, errors.New("ens: the RPC URL cannot be read")
	}
	hc := opt.HTTP
	if hc == nil {
		hc = http.DefaultClient
	}
	client, err := rpc.DialOptions(context.Background(), opt.RPCURL, rpc.WithHTTPClient(hc))
	if err != nil {
		return nil, errors.New("ens: the RPC URL cannot be used")
	}
	d := &Delister{
		rpc: client, rpcURL: opt.RPCURL, rpcHost: parsed.Host,
		resolver: common.HexToAddress(opt.UniversalResolver),
		key:      key, address: crypto.PubkeyToAddress(key.PublicKey),
		txs: opt.Transactions, log: opt.Log,
		receiptWait: opt.ReceiptWait, receiptPoll: opt.ReceiptPoll, forgetAfter: opt.ForgetAfter,
	}
	if d.receiptWait == 0 {
		d.receiptWait = 20 * time.Second
	}
	if d.receiptPoll == 0 {
		d.receiptPoll = 2 * time.Second
	}
	if d.forgetAfter == 0 {
		d.forgetAfter = 15 * time.Minute
	}
	return d, nil
}

func (d *Delister) Close() { d.rpc.Close() }

// Name implements delist.Delister.
func (*Delister) Name() string { return ActionName }

// MaxBackoff implements delist.Slow: a missing role or an empty wallet can
// last hours.
func (*Delister) MaxBackoff() time.Duration { return 5 * time.Minute }

// Address is the address the key signs as: the one to fund with Sepolia ETH
// and to grant the write role on the resolver.
func (d *Delister) Address() common.Address { return d.address }

// RPCHost is the RPC's host, for logs: the full URL may hold an API key.
func (d *Delister) RPCHost() string { return d.rpcHost }

// UniversalResolver is the configured Universal Resolver.
func (d *Delister) UniversalResolver() common.Address { return d.resolver }

// ErrWrongChain: the RPC does not serve Sepolia.
var ErrWrongChain = errors.New("ens: the RPC is not Ethereum Sepolia")

// CheckChain asks the RPC for its chain ID. ErrWrongChain means the URL
// points at another chain; any other error means the RPC could not be
// asked. Every transaction is signed for Sepolia only, so no other chain
// would take one; this check is what tells the operator at start.
func (d *Delister) CheckChain(ctx context.Context) error {
	d.mu.Lock()
	known := d.sepolia
	d.mu.Unlock()
	if known {
		return nil
	}
	var id hexutil.Big
	if err := d.call(ctx, &id, "eth_chainId"); err != nil {
		return fmt.Errorf("ens: the RPC at %s could not be asked for its chain ID: %w", d.rpcHost, err)
	}
	if id.ToInt().Cmp(big.NewInt(SepoliaChainID)) != 0 {
		return fmt.Errorf("%w: %s answers chain ID %s, Sepolia is %d", ErrWrongChain, d.rpcHost, id.ToInt(), SepoliaChainID)
	}
	d.mu.Lock()
	d.sepolia = true
	d.mu.Unlock()
	return nil
}

// call makes one JSON-RPC call. Its errors are cleaned of the RPC URL.
func (d *Delister) call(ctx context.Context, result any, method string, args ...any) error {
	if err := d.rpc.CallContext(ctx, result, method, args...); err != nil {
		return d.clean(method, err)
	}
	return nil
}

// rpcError is an error of one RPC call. It keeps the node's own error, for
// its revert data, and prints without the RPC URL.
type rpcError struct {
	text  string
	cause error
}

func (e *rpcError) Error() string { return e.text }
func (e *rpcError) Unwrap() error { return e.cause }

func (d *Delister) clean(method string, err error) error {
	text := strings.ReplaceAll(err.Error(), d.rpcURL, d.rpcHost)
	return &rpcError{text: method + ": " + text, cause: err}
}

// refused reports whether the node answered the call with an error of its
// own, as opposed to not being reached.
func refused(err error) bool {
	var answered rpc.Error
	return errors.As(err, &answered)
}

// missingRole reports whether a call reverted with the resolver's "missing
// role" error.
func missingRole(err error) bool {
	selector := strings.TrimPrefix(MissingRoleSelector, "0x")
	if strings.HasPrefix(strings.TrimPrefix(revertData(err), "0x"), selector) {
		return true
	}
	// Some nodes put the revert data only into the message.
	return strings.Contains(err.Error(), selector)
}

// revertData is the data a node sent with a revert, as hex, or "".
func revertData(err error) string {
	var withData rpc.DataError
	if errors.As(err, &withData) {
		if data, ok := withData.ErrorData().(string); ok {
			return data
		}
	}
	return ""
}

// neededRole reads the role bitmap out of a missing-role revert. The error
// is EACUnauthorizedAccountRoles(uint256 resource, uint256 roleBitmap,
// address account); on the deployed resolver the bitmap for a text record
// is 0x10. It is "" when the node did not send the data.
func neededRole(err error) string {
	raw, decodeErr := hexutil.Decode(revertData(err))
	if decodeErr != nil || len(raw) < 4+3*32 {
		return ""
	}
	return hexutil.EncodeBig(new(big.Int).SetBytes(raw[4+32 : 4+64]))
}

type callArgs struct {
	From *common.Address `json:"from,omitempty"`
	To   common.Address  `json:"to"`
	Data hexutil.Bytes   `json:"data"`
}

// block is "latest", or a block number for a read pinned to one block.
func block(number *big.Int) string {
	if number == nil {
		return "latest"
	}
	return hexutil.EncodeBig(number)
}

// Resolver finds the resolver a name uses now, through the Universal
// Resolver, and checks that it is a contract. Nothing remembers the answer.
func (d *Delister) Resolver(ctx context.Context, name string) (common.Address, error) {
	data, err := findResolverCall(name)
	if err != nil {
		return common.Address{}, err
	}
	var result hexutil.Bytes
	if err := d.call(ctx, &result, "eth_call", callArgs{To: d.resolver, Data: data}, "latest"); err != nil {
		return common.Address{}, fmt.Errorf("ens: the resolver of %s could not be looked up: %w", name, err)
	}
	resolver, err := decodeResolver(result)
	if err != nil {
		return common.Address{}, err
	}
	if resolver == (common.Address{}) {
		return common.Address{}, fmt.Errorf("ens: %s has no resolver", name)
	}
	var code hexutil.Bytes
	if err := d.call(ctx, &code, "eth_getCode", resolver, "latest"); err != nil {
		return common.Address{}, fmt.Errorf("ens: the resolver of %s could not be checked: %w", name, err)
	}
	if len(code) == 0 {
		return common.Address{}, fmt.Errorf("ens: the resolver of %s, %s, is not a contract", name, resolver)
	}
	return resolver, nil
}

// Text reads a text record of a name through the Universal Resolver, at the
// latest block or at the given one. An unset record is "".
func (d *Delister) Text(ctx context.Context, name, key string, at *big.Int) (string, error) {
	data, err := textCall(name, key)
	if err != nil {
		return "", err
	}
	var result hexutil.Bytes
	if err := d.call(ctx, &result, "eth_call", callArgs{To: d.resolver, Data: data}, block(at)); err != nil {
		return "", fmt.Errorf("ens: %s of %s could not be read: %w", key, name, err)
	}
	return decodeText(result)
}

// Simulate runs a delisting of the name as an eth_call from the given
// address on the given resolver, sending nothing. A sender without the
// write role gets an error for which MissingRole is true.
func (d *Delister) Simulate(ctx context.Context, from, resolver common.Address, name string) error {
	data, err := DelistCall(name)
	if err != nil {
		return err
	}
	var result hexutil.Bytes
	return d.call(ctx, &result, "eth_call", callArgs{From: &from, To: resolver, Data: data}, "latest")
}

// MissingRole reports whether a Simulate error is the resolver's "missing
// role" revert.
func MissingRole(err error) bool { return err != nil && missingRole(err) }

// Delist implements delist.Delister. It is safe to repeat: a name that
// already reads delisted needs nothing, and a transaction that was sent is
// followed up before another is thought of.
func (d *Delister) Delist(ctx context.Context, provider string) error {
	if err := d.CheckChain(ctx); err != nil {
		return err
	}
	status, err := d.Text(ctx, provider, StatusKey, nil)
	if err != nil {
		return err
	}
	if status == Delisted {
		return nil
	}
	hash, sentAt, err := d.txs.ActionTx(ctx, provider, ActionName)
	if err != nil {
		return err
	}
	if hash != "" {
		return d.follow(ctx, provider, common.HexToHash(hash), sentAt)
	}
	return d.send(ctx, provider)
}

// send simulates the delisting and, when that passes, sends it.
func (d *Delister) send(ctx context.Context, provider string) error {
	resolver, err := d.Resolver(ctx, provider)
	if err != nil {
		return err
	}
	data, err := DelistCall(provider)
	if err != nil {
		return err
	}
	if err := d.Simulate(ctx, d.address, resolver, provider); err != nil {
		if missingRole(err) {
			role := "the write role"
			if bitmap := neededRole(err); bitmap != "" {
				role = "role " + bitmap
			}
			return fmt.Errorf("ens: missing role: %s does not hold %s on resolver %s, which %s uses; the resolver's operator must grant it (revert %s)",
				d.address, role, resolver, provider, MissingRoleSelector)
		}
		return fmt.Errorf("ens: the simulation from %s on resolver %s failed: %w", d.address, resolver, err)
	}
	var estimate hexutil.Uint64
	if err := d.call(ctx, &estimate, "eth_estimateGas", callArgs{From: &d.address, To: resolver, Data: data}); err != nil {
		return fmt.Errorf("ens: the gas could not be estimated: %w", err)
	}
	// Twice the estimate: estimates ran out of gas on this contract.
	gas := 2 * uint64(estimate)

	var nonce hexutil.Uint64
	if err := d.call(ctx, &nonce, "eth_getTransactionCount", d.address, "pending"); err != nil {
		return fmt.Errorf("ens: the nonce could not be read: %w", err)
	}
	var gasPrice, tip, balance hexutil.Big
	if err := d.call(ctx, &gasPrice, "eth_gasPrice"); err != nil {
		return fmt.Errorf("ens: the gas price could not be read: %w", err)
	}
	if err := d.call(ctx, &tip, "eth_maxPriorityFeePerGas"); err != nil {
		return fmt.Errorf("ens: the priority fee could not be read: %w", err)
	}
	// Room for the base fee to double before the transaction is mined.
	feeCap := new(big.Int).Mul(gasPrice.ToInt(), big.NewInt(2))
	tipCap := tip.ToInt()
	if tipCap.Cmp(feeCap) > 0 {
		tipCap = feeCap
	}
	if err := d.call(ctx, &balance, "eth_getBalance", d.address, "latest"); err != nil {
		return fmt.Errorf("ens: the balance could not be read: %w", err)
	}
	if most := new(big.Int).Mul(feeCap, new(big.Int).SetUint64(gas)); balance.ToInt().Cmp(most) < 0 {
		return fmt.Errorf("ens: no funds: %s holds %s wei on Sepolia and the transaction may cost up to %s; send it Sepolia ETH",
			d.address, balance.ToInt(), most)
	}

	chainID := big.NewInt(SepoliaChainID)
	signed, err := types.SignNewTx(d.key, types.LatestSignerForChainID(chainID), &types.DynamicFeeTx{
		ChainID: chainID, Nonce: uint64(nonce), GasTipCap: tipCap, GasFeeCap: feeCap, Gas: gas, To: &resolver, Data: data,
	})
	if err != nil {
		return errors.New("ens: the transaction could not be signed")
	}
	raw, err := signed.MarshalBinary()
	if err != nil {
		return errors.New("ens: the transaction could not be encoded")
	}
	hash := signed.Hash()
	// Saved before it leaves: whatever happens next, the following try
	// looks this transaction up before it sends another.
	if err := d.txs.SaveActionTx(ctx, provider, ActionName, hash.Hex()); err != nil {
		return err
	}
	var sent common.Hash
	if err := d.call(ctx, &sent, "eth_sendRawTransaction", hexutil.Bytes(raw)); err != nil {
		if refused(err) && !strings.Contains(err.Error(), "already known") {
			// The node said no: this transaction is not in flight.
			if clearErr := d.clear(provider); clearErr != nil {
				return clearErr
			}
			return fmt.Errorf("ens: the RPC refused the transaction from %s: %w", d.address, err)
		}
		// Whether it left is not known: the hash stays.
		return fmt.Errorf("ens: transaction %s may not have been sent: %w", hash, err)
	}
	d.log.Info("ens delisting sent", "provider", provider, "tx", hash.Hex(), "from", d.address.Hex(),
		"resolver", resolver.Hex(), "gas_limit", gas, "nonce", uint64(nonce))
	return d.follow(ctx, provider, hash, time.Now())
}

// clear forgets the saved transaction, even when ctx has just ended.
func (d *Delister) clear(provider string) error {
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()
	return d.txs.ClearActionTx(ctx, provider, ActionName)
}

type receipt struct {
	Status      hexutil.Uint64 `json:"status"`
	BlockNumber *hexutil.Big   `json:"blockNumber"`
}

// follow finds out what became of a sent transaction. Mined and read back
// as delisted: done. Not mined yet: a delist.Waiting. Reverted, or lost for
// longer than forgetAfter: the hash is forgotten, so the next try may send
// another.
func (d *Delister) follow(ctx context.Context, provider string, hash common.Hash, sentAt time.Time) error {
	deadline := time.Now().Add(d.receiptWait)
	for {
		var mined *receipt
		if err := d.call(ctx, &mined, "eth_getTransactionReceipt", hash); err != nil {
			return fmt.Errorf("ens: transaction %s could not be looked up: %w", hash, err)
		}
		if mined != nil && mined.BlockNumber != nil {
			return d.readBack(ctx, provider, hash, mined)
		}
		if time.Now().Add(d.receiptPoll).After(deadline) {
			break
		}
		select {
		case <-ctx.Done():
			return &delist.Waiting{For: fmt.Sprintf("transaction %s is sent and not mined yet", hash)}
		case <-time.After(d.receiptPoll):
		}
	}
	var pending json.RawMessage
	if err := d.call(ctx, &pending, "eth_getTransactionByHash", hash); err != nil {
		return fmt.Errorf("ens: transaction %s could not be looked up: %w", hash, err)
	}
	if len(pending) > 0 && string(pending) != "null" {
		return &delist.Waiting{For: fmt.Sprintf("transaction %s is sent and not mined yet", hash)}
	}
	if age := time.Since(sentAt); age < d.forgetAfter {
		return &delist.Waiting{For: fmt.Sprintf("transaction %s is not shown by the RPC yet", hash)}
	}
	if err := d.clear(provider); err != nil {
		return err
	}
	return fmt.Errorf("ens: transaction %s is not known to the RPC %s after it was saved; it is given up and another will be sent",
		hash, time.Since(sentAt).Round(time.Second))
}

// readBack checks a mined transaction: only a record that reads delisted at
// the transaction's block makes the action done.
func (d *Delister) readBack(ctx context.Context, provider string, hash common.Hash, mined *receipt) error {
	at := mined.BlockNumber.ToInt()
	if mined.Status != 1 {
		if err := d.clear(provider); err != nil {
			return err
		}
		return fmt.Errorf("ens: transaction %s reverted in block %s", hash, at)
	}
	status, err := d.Text(ctx, provider, StatusKey, at)
	if err != nil {
		// The hash stays: the next try reads back again.
		return fmt.Errorf("ens: transaction %s is mined in block %s but the record could not be read back: %w", hash, at, err)
	}
	if status != Delisted {
		if err := d.clear(provider); err != nil {
			return err
		}
		return fmt.Errorf("ens: transaction %s is mined in block %s but %s of %s reads %q there, not %q", hash, at, StatusKey, provider, status, Delisted)
	}
	d.log.Info("ens delisting mined and read back", "provider", provider, "tx", hash.Hex(), "block", at.String())
	return nil
}
