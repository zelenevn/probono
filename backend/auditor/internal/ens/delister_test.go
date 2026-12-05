package ens

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"math/big"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/ethereum/go-ethereum/common"
	"github.com/ethereum/go-ethereum/common/hexutil"
	"github.com/ethereum/go-ethereum/core/types"
	"github.com/ethereum/go-ethereum/crypto"

	"github.com/zelenevn/probono/backend/auditor/internal/delist"
)

const (
	// A key made for these tests; it holds nothing anywhere.
	testKey = "4c0883a69102937d6231471b5dbb6204fe5129617082792ae468d01a3f362318"
	// A secret in the RPC URL, as hosted RPCs have.
	rpcSecret = "RPCSECRET123"
	mineBlock = 0x10
)

var (
	resolverAddress = common.HexToAddress("0xDc976B182674c836472a8b5cf9E7381115CC0dA6")
	universal       = common.HexToAddress(DefaultUniversalResolver)
)

// rpcFailure is a JSON-RPC error answer.
type rpcFailure struct {
	Code    int    `json:"code"`
	Message string `json:"message"`
	Data    any    `json:"data,omitempty"`
}

// chain is a scripted Sepolia behind JSON-RPC: one resolver with status
// records, found through the Universal Resolver.
type chain struct {
	t  *testing.T
	mu sync.Mutex

	chainID int64
	status  map[string]string
	roles   map[common.Address]bool
	balance *big.Int
	// mineAfter is how many times a receipt is asked for before the
	// transaction is mined; negative: never.
	mineAfter int
	// revert mines transactions as reverted; inert mines them without
	// changing the record.
	revert, inert bool
	// refuse is the node's answer to eth_sendRawTransaction; sendStatus,
	// when not 0, is the HTTP status it answers that call with instead.
	refuse     *rpcFailure
	sendStatus int
	down       bool
	// beforeSend runs when a raw transaction arrives, before it is taken.
	beforeSend func(hash common.Hash)

	sent    []*types.Transaction
	asked   map[common.Hash]int
	mined   map[common.Hash]bool
	known   map[common.Hash]bool
	methods []string
	readAt  []string // the block of every status read
	url     string
}

func newChain(t *testing.T) *chain {
	c := &chain{
		t: t, chainID: SepoliaChainID,
		status:  map[string]string{retired: "delisted", open: "active"},
		roles:   map[common.Address]bool{},
		balance: new(big.Int).Exp(big.NewInt(10), big.NewInt(18), nil),
		asked:   map[common.Hash]int{}, mined: map[common.Hash]bool{}, known: map[common.Hash]bool{},
	}
	srv := httptest.NewServer(http.HandlerFunc(c.serve))
	t.Cleanup(srv.Close)
	c.url = srv.URL + "/v3/" + rpcSecret
	return c
}

func (c *chain) set(edit func()) {
	c.mu.Lock()
	defer c.mu.Unlock()
	edit()
}

func (c *chain) called(method string) int {
	c.mu.Lock()
	defer c.mu.Unlock()
	n := 0
	for _, m := range c.methods {
		if m == method {
			n++
		}
	}
	return n
}

func (c *chain) transactions() []*types.Transaction {
	c.mu.Lock()
	defer c.mu.Unlock()
	return slices.Clone(c.sent)
}

func (c *chain) serve(w http.ResponseWriter, r *http.Request) {
	var request struct {
		ID     json.RawMessage   `json:"id"`
		Method string            `json:"method"`
		Params []json.RawMessage `json:"params"`
	}
	if err := json.NewDecoder(r.Body).Decode(&request); err != nil {
		http.Error(w, "not JSON-RPC", http.StatusBadRequest)
		return
	}
	c.mu.Lock()
	c.methods = append(c.methods, request.Method)
	down, sendStatus := c.down, c.sendStatus
	c.mu.Unlock()
	if down {
		http.Error(w, "bad gateway", http.StatusBadGateway)
		return
	}
	if request.Method == "eth_sendRawTransaction" && sendStatus != 0 {
		http.Error(w, "upstream timed out", sendStatus)
		return
	}
	result, failure := c.answer(request.Method, request.Params)
	answer := map[string]any{"jsonrpc": "2.0", "id": request.ID}
	if failure != nil {
		answer["error"] = failure
	} else {
		answer["result"] = result
	}
	w.Header().Set("Content-Type", "application/json")
	json.NewEncoder(w).Encode(answer)
}

func (c *chain) answer(method string, params []json.RawMessage) (any, *rpcFailure) {
	switch method {
	case "eth_chainId":
		c.mu.Lock()
		defer c.mu.Unlock()
		return hexutil.EncodeBig(big.NewInt(c.chainID)), nil
	case "eth_call":
		var call struct {
			From *common.Address `json:"from"`
			To   common.Address  `json:"to"`
			Data hexutil.Bytes   `json:"data"`
		}
		var at string
		json.Unmarshal(params[0], &call)
		json.Unmarshal(params[1], &at)
		return c.call(call.From, call.To, call.Data, at)
	case "eth_getCode":
		var address common.Address
		json.Unmarshal(params[0], &address)
		if address == resolverAddress {
			return "0x6080604052", nil
		}
		return "0x", nil
	case "eth_estimateGas":
		return "0x186a0", nil // 100,000
	case "eth_getTransactionCount":
		// A mined transaction uses up its nonce, reverted or not.
		c.mu.Lock()
		defer c.mu.Unlock()
		return hexutil.EncodeUint64(uint64(7 + len(c.mined))), nil
	case "eth_gasPrice":
		return "0x3b9aca00", nil // 1 gwei
	case "eth_maxPriorityFeePerGas":
		return "0x5f5e100", nil // 0.1 gwei
	case "eth_getBalance":
		c.mu.Lock()
		defer c.mu.Unlock()
		return hexutil.EncodeBig(c.balance), nil
	case "eth_sendRawTransaction":
		var raw hexutil.Bytes
		json.Unmarshal(params[0], &raw)
		tx := new(types.Transaction)
		if err := tx.UnmarshalBinary(raw); err != nil {
			return nil, &rpcFailure{Code: -32000, Message: "rlp: " + err.Error()}
		}
		c.mu.Lock()
		before, refuse := c.beforeSend, c.refuse
		c.mu.Unlock()
		if before != nil {
			before(tx.Hash())
		}
		if refuse != nil {
			return nil, refuse
		}
		c.mu.Lock()
		defer c.mu.Unlock()
		c.sent = append(c.sent, tx)
		c.known[tx.Hash()] = true
		return tx.Hash().Hex(), nil
	case "eth_getTransactionReceipt":
		var hash common.Hash
		json.Unmarshal(params[0], &hash)
		c.mu.Lock()
		defer c.mu.Unlock()
		if !c.known[hash] {
			return nil, nil
		}
		c.asked[hash]++
		if c.mineAfter < 0 || c.asked[hash] <= c.mineAfter {
			return nil, nil
		}
		status := "0x1"
		if c.revert {
			status = "0x0"
		} else if !c.mined[hash] && !c.inert {
			c.apply(hash)
		}
		c.mined[hash] = true
		return map[string]any{"status": status, "blockNumber": hexutil.EncodeUint64(mineBlock), "transactionHash": hash.Hex()}, nil
	case "eth_getTransactionByHash":
		var hash common.Hash
		json.Unmarshal(params[0], &hash)
		c.mu.Lock()
		defer c.mu.Unlock()
		if !c.known[hash] {
			return nil, nil
		}
		return map[string]any{"hash": hash.Hex()}, nil
	}
	c.t.Errorf("unexpected RPC method %s", method)
	return nil, &rpcFailure{Code: -32601, Message: "method not found"}
}

// apply carries out a mined setText. Called with the lock held.
func (c *chain) apply(hash common.Hash) {
	for _, tx := range c.sent {
		if tx.Hash() != hash {
			continue
		}
		values, err := contracts.Methods["setText"].Inputs.Unpack(tx.Data()[4:])
		if err != nil {
			c.t.Errorf("a transaction that is not setText was mined: %x", tx.Data())
			return
		}
		if values[1] == StatusKey {
			c.status[dnsDecode(values[0].([]byte))] = values[2].(string)
		}
	}
}

func dnsDecode(wire []byte) string {
	var labels []string
	for len(wire) > 0 && wire[0] != 0 {
		n := int(wire[0])
		labels = append(labels, string(wire[1:1+n]))
		wire = wire[1+n:]
	}
	return strings.Join(labels, ".")
}

func (c *chain) call(from *common.Address, to common.Address, data []byte, at string) (any, *rpcFailure) {
	c.mu.Lock()
	defer c.mu.Unlock()
	method, err := contracts.MethodById(data[:4])
	if err != nil {
		return nil, &rpcFailure{Code: 3, Message: "execution reverted"}
	}
	args, _ := method.Inputs.Unpack(data[4:])
	switch {
	case to == universal && method.Name == "findResolver":
		name := dnsDecode(args[0].([]byte))
		out, _ := method.Outputs.Pack(resolverAddress, Namehash(name), common.Big0)
		return hexutil.Encode(out), nil
	case to == universal && method.Name == "resolveWithGateways":
		c.readAt = append(c.readAt, at)
		name := dnsDecode(args[0].([]byte))
		text, _ := contracts.Methods["text"].Outputs.Pack(c.status[name])
		if _, set := c.status[name]; !set {
			text = nil
		}
		out, _ := method.Outputs.Pack(text, resolverAddress)
		return hexutil.Encode(out), nil
	case to == resolverAddress && method.Name == "setText":
		if from == nil {
			from = &common.Address{}
		}
		if !c.roles[*from] {
			// EACUnauthorizedAccountRoles(resource, roleBitmap, account), as
			// the deployed resolver answered on 2026-12-05.
			return nil, &rpcFailure{Code: 3, Message: "execution reverted", Data: MissingRoleSelector +
				"cd423760c9650eb549b1615f6cf96d420e32aadcea2ff5fe11c26457244adcc1" +
				"0000000000000000000000000000000000000000000000000000000000000010" +
				"000000000000000000000000" + strings.ToLower(strings.TrimPrefix(from.Hex(), "0x"))}
		}
		return "0x", nil
	}
	return nil, &rpcFailure{Code: 3, Message: "execution reverted"}
}

// txTable keeps the saved transaction of each provider, as the database
// does.
type txTable struct {
	mu     sync.Mutex
	hashes map[string]string
	sentAt map[string]time.Time
	saves  []string
}

func newTable() *txTable {
	return &txTable{hashes: map[string]string{}, sentAt: map[string]time.Time{}}
}

func (t *txTable) ActionTx(_ context.Context, provider, action string) (string, time.Time, error) {
	t.mu.Lock()
	defer t.mu.Unlock()
	return t.hashes[provider], t.sentAt[provider], nil
}

func (t *txTable) SaveActionTx(_ context.Context, provider, action, hash string) error {
	t.mu.Lock()
	defer t.mu.Unlock()
	if action != ActionName {
		return fmt.Errorf("saved under action %q", action)
	}
	t.hashes[provider], t.sentAt[provider] = hash, time.Now()
	t.saves = append(t.saves, hash)
	return nil
}

func (t *txTable) ClearActionTx(_ context.Context, provider, action string) error {
	t.mu.Lock()
	defer t.mu.Unlock()
	delete(t.hashes, provider)
	delete(t.sentAt, provider)
	return nil
}

func (t *txTable) saved(provider string) string {
	t.mu.Lock()
	defer t.mu.Unlock()
	return t.hashes[provider]
}

// rig is a delister on a scripted chain, with everything it says collected.
type rig struct {
	t     *testing.T
	chain *chain
	txs   *txTable
	logs  *bytes.Buffer
	said  []string // every error text
	*Delister
}

type syncWriter struct {
	mu sync.Mutex
	w  io.Writer
}

func (s *syncWriter) Write(p []byte) (int, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.w.Write(p)
}

func newRig(t *testing.T, edit func(*Options)) *rig {
	t.Helper()
	r := &rig{t: t, chain: newChain(t), txs: newTable(), logs: &bytes.Buffer{}}
	opt := Options{
		RPCURL: r.chain.url, UniversalResolver: DefaultUniversalResolver, Key: "0x" + testKey,
		Transactions: r.txs,
		Log:          slog.New(slog.NewJSONHandler(&syncWriter{w: r.logs}, &slog.HandlerOptions{Level: slog.LevelDebug})),
		ReceiptWait:  200 * time.Millisecond, ReceiptPoll: 5 * time.Millisecond, ForgetAfter: time.Hour,
	}
	if edit != nil {
		edit(&opt)
	}
	d, err := New(opt)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(d.Close)
	r.Delister = d
	// The auditor's address holds the role unless a test takes it away.
	r.chain.roles[d.Address()] = true
	// Whatever the test did, the key and the RPC's secret were never said.
	t.Cleanup(func() {
		for _, text := range append(r.said, r.logs.String()) {
			for _, secret := range []string{testKey, testKey[:16], testKey[48:], rpcSecret} {
				if strings.Contains(strings.ToLower(text), strings.ToLower(secret)) {
					t.Errorf("a log line or an error holds a secret (%s…): %s", secret[:4], text)
				}
			}
		}
	})
	return r
}

// delist runs one try and notes what it said.
func (r *rig) delist(provider string) error {
	r.t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	err := r.Delist(ctx, provider)
	if err != nil {
		r.said = append(r.said, err.Error())
	}
	return err
}

func waiting(err error) bool {
	var w *delist.Waiting
	return errors.As(err, &w)
}

func TestAddressOfTheKey(t *testing.T) {
	r := newRig(t, nil)
	// The address of the test key, as any wallet derives it.
	if got := r.Address().Hex(); got != "0x2c7536E3605D9C16a7a3D7b1898e529396a65c23" {
		t.Errorf("Address = %s", got)
	}
	if r.Name() != "ens" || r.MaxBackoff() < 2*time.Minute || r.UniversalResolver() != universal {
		t.Errorf("Name %q, MaxBackoff %s, UniversalResolver %s", r.Name(), r.MaxBackoff(), r.UniversalResolver())
	}
	if strings.Contains(r.RPCHost(), rpcSecret) || !strings.HasPrefix(r.RPCHost(), "127.0.0.1:") {
		t.Errorf("RPCHost = %q", r.RPCHost())
	}
}

func TestParseKey(t *testing.T) {
	want := common.HexToAddress("0x2c7536E3605D9C16a7a3D7b1898e529396a65c23")
	for _, text := range []string{testKey, "0x" + testKey, "  0x" + testKey + "\n", strings.ToUpper(testKey)} {
		key, err := ParseKey(text)
		if err != nil || crypto.PubkeyToAddress(key.PublicKey) != want {
			t.Errorf("ParseKey(%d chars) = %v", len(text), err)
		}
	}
	for _, text := range []string{"", "0x", testKey[:62], testKey + "00", "zz" + testKey[2:], strings.Repeat("0", 64)} {
		_, err := ParseKey(text)
		if err == nil {
			t.Errorf("a key of %d characters was read", len(text))
			continue
		}
		// The error does not repeat what it was given.
		if len(text) > 8 && strings.Contains(err.Error(), text[2:10]) {
			t.Errorf("the error repeats the key: %v", err)
		}
	}
	for name, edit := range map[string]func(*Options){
		"a bad key":                func(o *Options) { o.Key = "not-a-key-" + testKey[:20] },
		"a bad Universal Resolver": func(o *Options) { o.UniversalResolver = "0x1234" },
		"a bad RPC URL":            func(o *Options) { o.RPCURL = "://" + rpcSecret },
	} {
		opt := Options{RPCURL: "http://127.0.0.1:1", UniversalResolver: DefaultUniversalResolver, Key: testKey}
		edit(&opt)
		_, err := New(opt)
		if err == nil || strings.Contains(err.Error(), testKey[:20]) || strings.Contains(err.Error(), rpcSecret) {
			t.Errorf("%s: err = %v", name, err)
		}
	}
}

func TestDelistSendsOneTransactionAndReadsBack(t *testing.T) {
	r := newRig(t, nil)
	// The hash is in the table before the transaction reaches the node.
	savedFirst := false
	r.chain.beforeSend = func(hash common.Hash) { savedFirst = r.txs.saved(open) == hash.Hex() }

	if err := r.delist(open); err != nil {
		t.Fatal(err)
	}
	sent := r.chain.transactions()
	if len(sent) != 1 {
		t.Fatalf("%d transactions sent, want 1", len(sent))
	}
	tx := sent[0]
	want, _ := DelistCall(open)
	if tx.To() == nil || *tx.To() != resolverAddress {
		t.Errorf("to = %v, want the resolver the Universal Resolver named, %s", tx.To(), resolverAddress)
	}
	if !bytes.Equal(tx.Data(), want) || hexutil.Encode(tx.Data()[:4]) != SetTextSelector {
		t.Errorf("data = %x", tx.Data())
	}
	if tx.ChainId().Int64() != SepoliaChainID || tx.Type() != types.DynamicFeeTxType || tx.Value().Sign() != 0 {
		t.Errorf("chain ID %s, type %d, value %s", tx.ChainId(), tx.Type(), tx.Value())
	}
	sender, err := types.Sender(types.LatestSignerForChainID(big.NewInt(SepoliaChainID)), tx)
	if err != nil || sender != r.Address() {
		t.Errorf("the transaction recovers to %s, %v; want the auditor's address %s", sender, err, r.Address())
	}
	// Twice the estimate of 100,000; the nonce and the fees the node gave.
	if tx.Gas() != 200_000 || tx.Nonce() != 7 || tx.GasFeeCap().Int64() != 2_000_000_000 || tx.GasTipCap().Int64() != 100_000_000 {
		t.Errorf("gas %d, nonce %d, fee cap %s, tip %s", tx.Gas(), tx.Nonce(), tx.GasFeeCap(), tx.GasTipCap())
	}
	if !savedFirst || r.txs.saved(open) != tx.Hash().Hex() {
		t.Errorf("the hash was saved before the send: %v; saved now: %q", savedFirst, r.txs.saved(open))
	}
	// Simulated before it was sent, and read back at the block it was
	// mined in.
	r.chain.mu.Lock()
	methods, readAt := slices.Clone(r.chain.methods), slices.Clone(r.chain.readAt)
	r.chain.mu.Unlock()
	if simulate, send := slices.Index(methods, "eth_estimateGas"), slices.Index(methods, "eth_sendRawTransaction"); simulate < 0 || simulate > send {
		t.Errorf("methods = %v", methods)
	}
	if !slices.Equal(readAt, []string{"latest", hexutil.EncodeUint64(mineBlock)}) {
		t.Errorf("status was read at %v", readAt)
	}
	if got := r.chain.status[open]; got != "delisted" {
		t.Errorf("status = %q", got)
	}
	if !strings.Contains(r.logs.String(), tx.Hash().Hex()) || !strings.Contains(r.logs.String(), r.Address().Hex()) {
		t.Errorf("the log does not name the transaction and the sender: %s", r.logs)
	}

	// Again: the record reads delisted, nothing is sent.
	if err := r.delist(open); err != nil {
		t.Fatal(err)
	}
	if n := len(r.chain.transactions()); n != 1 {
		t.Errorf("%d transactions after a second try", n)
	}
}

func TestAlreadyDelistedSendsNothing(t *testing.T) {
	r := newRig(t, nil)
	if err := r.delist(retired); err != nil {
		t.Fatal(err)
	}
	for _, method := range []string{"eth_sendRawTransaction", "eth_estimateGas", "eth_getTransactionCount"} {
		if n := r.chain.called(method); n != 0 {
			t.Errorf("%s was called %d times for a name that is delisted", method, n)
		}
	}
	if r.txs.saved(retired) != "" {
		t.Error("a hash was saved")
	}
}

func TestMissingRoleIsReportedAndSendsNothing(t *testing.T) {
	r := newRig(t, nil)
	r.chain.set(func() { r.chain.roles = map[common.Address]bool{} })
	err := r.delist(open)
	if err == nil || waiting(err) {
		t.Fatalf("Delist without the role = %v", err)
	}
	// The operator learns what to grant, to whom, and where.
	for _, want := range []string{"missing role", r.Address().Hex(), "role 0x10", resolverAddress.Hex(), open, MissingRoleSelector} {
		if !strings.Contains(err.Error(), want) {
			t.Errorf("the error lacks %q: %v", want, err)
		}
	}
	if n := len(r.chain.transactions()) + r.chain.called("eth_sendRawTransaction") + r.chain.called("eth_estimateGas"); n != 0 {
		t.Error("something was estimated or sent without the role")
	}
	if r.txs.saved(open) != "" {
		t.Error("a hash was saved")
	}

	// The role is granted: the next try goes through.
	r.chain.set(func() { r.chain.roles[r.Address()] = true })
	if err := r.delist(open); err != nil {
		t.Fatal(err)
	}
	if len(r.chain.transactions()) != 1 {
		t.Error("no transaction after the role was granted")
	}
}

func TestMissingRoleInTheMessageOnly(t *testing.T) {
	// A node that puts the revert data into the message.
	if !missingRole(errors.New("execution reverted: custom error 0x4b27a133")) || missingRole(errors.New("execution reverted")) {
		t.Error("missingRole misreads a plain message")
	}
	if MissingRole(nil) {
		t.Error("no error is a missing role")
	}
}

func TestNoFundsIsReportedAndSendsNothing(t *testing.T) {
	r := newRig(t, nil)
	r.chain.set(func() { r.chain.balance = big.NewInt(399_999_999_999_999) })
	err := r.delist(open)
	// 200,000 gas at 2 gwei is 4e14 wei.
	for _, want := range []string{"no funds", r.Address().Hex(), "399999999999999", "400000000000000"} {
		if err == nil || !strings.Contains(err.Error(), want) {
			t.Errorf("the error lacks %q: %v", want, err)
		}
	}
	if r.chain.called("eth_sendRawTransaction") != 0 || r.txs.saved(open) != "" {
		t.Error("a transaction was signed off without funds")
	}
	r.chain.set(func() { r.chain.balance = big.NewInt(400_000_000_000_000) })
	if err := r.delist(open); err != nil {
		t.Errorf("with exactly enough: %v", err)
	}
}

func TestATransactionNotMinedYetIsWaitedFor(t *testing.T) {
	r := newRig(t, func(o *Options) { o.ReceiptWait = 30 * time.Millisecond })
	r.chain.set(func() { r.chain.mineAfter = -1 })
	err := r.delist(open)
	if !waiting(err) || !strings.Contains(err.Error(), "not mined yet") {
		t.Fatalf("Delist with the transaction pending = %v", err)
	}
	hash := r.txs.saved(open)
	if len(r.chain.transactions()) != 1 || hash == "" || !strings.Contains(err.Error(), hash) {
		t.Fatalf("sent %d, saved %q, said %v", len(r.chain.transactions()), hash, err)
	}
	// Tried again while it is pending: still one transaction.
	for range 3 {
		if err := r.delist(open); !waiting(err) {
			t.Fatalf("a further try = %v", err)
		}
	}
	// It is mined: the next try reads back and is done.
	r.chain.set(func() { r.chain.mineAfter = 0 })
	if err := r.delist(open); err != nil {
		t.Fatal(err)
	}
	if n := len(r.chain.transactions()); n != 1 {
		t.Errorf("%d transactions for one delisting", n)
	}
	if len(r.txs.saves) != 1 {
		t.Errorf("%d hashes were saved", len(r.txs.saves))
	}
}

// A restart: a new delister, the hash in the table. The transaction is
// looked up; no second one is sent.
func TestARestartFollowsTheSavedTransaction(t *testing.T) {
	first := newRig(t, func(o *Options) { o.ReceiptWait = 20 * time.Millisecond })
	first.chain.set(func() { first.chain.mineAfter = -1 })
	if err := first.delist(open); !waiting(err) {
		t.Fatal(err)
	}
	hash := first.txs.saved(open)

	restarted, err := New(Options{
		RPCURL: first.chain.url, UniversalResolver: DefaultUniversalResolver, Key: testKey, Transactions: first.txs,
		Log: slog.New(slog.NewTextHandler(io.Discard, nil)), ReceiptWait: 20 * time.Millisecond, ReceiptPoll: 5 * time.Millisecond,
	})
	if err != nil {
		t.Fatal(err)
	}
	defer restarted.Close()
	ctx := context.Background()
	if err := restarted.Delist(ctx, open); !waiting(err) {
		t.Fatalf("the first try after the restart = %v", err)
	}
	first.chain.set(func() { first.chain.mineAfter = 0 })
	if err := restarted.Delist(ctx, open); err != nil {
		t.Fatal(err)
	}
	sent := first.chain.transactions()
	if len(sent) != 1 || sent[0].Hash().Hex() != hash {
		t.Errorf("%d transactions after the restart, want the one saved", len(sent))
	}
	if n := first.chain.called("eth_sendRawTransaction"); n != 1 {
		t.Errorf("eth_sendRawTransaction was called %d times", n)
	}
}

func TestARevertedTransactionIsGivenUp(t *testing.T) {
	r := newRig(t, nil)
	r.chain.set(func() { r.chain.revert = true })
	err := r.delist(open)
	if err == nil || waiting(err) || !strings.Contains(err.Error(), "reverted in block 16") {
		t.Fatalf("Delist with a reverting transaction = %v", err)
	}
	if r.txs.saved(open) != "" {
		t.Error("the reverted transaction's hash is still saved")
	}
	// The next try may send another.
	r.chain.set(func() { r.chain.revert = false })
	if err := r.delist(open); err != nil {
		t.Fatal(err)
	}
	if n := len(r.chain.transactions()); n != 2 {
		t.Errorf("%d transactions, want the reverted one and its successor", n)
	}
}

func TestReadBackMismatchIsNotDone(t *testing.T) {
	r := newRig(t, nil)
	// Mined, but the record still reads active.
	r.chain.set(func() { r.chain.inert = true })
	err := r.delist(open)
	if err == nil || waiting(err) || !strings.Contains(err.Error(), `reads "active"`) {
		t.Fatalf("Delist with a transaction that changed nothing = %v", err)
	}
	if r.txs.saved(open) != "" {
		t.Error("the hash is still saved")
	}
}

func TestALostTransactionIsForgottenOnlyWhenOld(t *testing.T) {
	r := newRig(t, func(o *Options) { o.ReceiptWait = 10 * time.Millisecond; o.ForgetAfter = 150 * time.Millisecond })
	// Saved by a run that stopped before the node had it.
	lost := common.HexToHash("0x1111111111111111111111111111111111111111111111111111111111111111")
	r.txs.SaveActionTx(context.Background(), open, ActionName, lost.Hex())

	if err := r.delist(open); !waiting(err) || !strings.Contains(err.Error(), "not shown by the RPC yet") {
		t.Fatalf("Delist with a young unknown transaction = %v", err)
	}
	if r.chain.called("eth_sendRawTransaction") != 0 {
		t.Fatal("a second transaction was sent while the first could still show up")
	}
	time.Sleep(160 * time.Millisecond)
	err := r.delist(open)
	if err == nil || waiting(err) || !strings.Contains(err.Error(), "given up") || r.txs.saved(open) != "" {
		t.Fatalf("Delist with an old unknown transaction = %v, saved %q", err, r.txs.saved(open))
	}
	if err := r.delist(open); err != nil {
		t.Fatal(err)
	}
	if n := len(r.chain.transactions()); n != 1 {
		t.Errorf("%d transactions", n)
	}
}

func TestARefusedTransactionIsNotInFlight(t *testing.T) {
	r := newRig(t, nil)
	r.chain.set(func() {
		r.chain.refuse = &rpcFailure{Code: -32000, Message: "insufficient funds for gas * price + value"}
	})
	err := r.delist(open)
	if err == nil || !strings.Contains(err.Error(), "refused") || !strings.Contains(err.Error(), "insufficient funds") {
		t.Fatalf("Delist with a node that refuses = %v", err)
	}
	if r.txs.saved(open) != "" {
		t.Error("the refused transaction's hash is still saved")
	}

	// The node has it already: that one is in flight.
	r.chain.set(func() { r.chain.refuse = &rpcFailure{Code: -32000, Message: "already known"} })
	if err := r.delist(open); err == nil || r.txs.saved(open) == "" {
		t.Errorf("an 'already known' answer: %v, saved %q", err, r.txs.saved(open))
	}
}

// The send got no answer: nobody knows whether the transaction left, so the
// hash stays and nothing else is sent until it is looked up.
func TestASendWithoutAnAnswerKeepsTheHash(t *testing.T) {
	r := newRig(t, func(o *Options) { o.ReceiptWait = 10 * time.Millisecond })
	r.chain.set(func() { r.chain.sendStatus = http.StatusGatewayTimeout })
	err := r.delist(open)
	if err == nil || !strings.Contains(err.Error(), "may not have been sent") {
		t.Fatalf("Delist with a send that timed out = %v", err)
	}
	hash := r.txs.saved(open)
	if hash == "" {
		t.Fatal("the hash was dropped")
	}
	r.chain.set(func() { r.chain.sendStatus = 0 })
	if err := r.delist(open); !waiting(err) {
		t.Fatalf("the next try = %v", err)
	}
	if n := r.chain.called("eth_sendRawTransaction"); n != 1 {
		t.Errorf("eth_sendRawTransaction was called %d times", n)
	}
}

func TestWrongChainSendsNothing(t *testing.T) {
	r := newRig(t, nil)
	r.chain.set(func() { r.chain.chainID = 1 })
	err := r.CheckChain(context.Background())
	if !errors.Is(err, ErrWrongChain) || !strings.Contains(err.Error(), "chain ID 1") || !strings.Contains(err.Error(), "11155111") {
		t.Fatalf("CheckChain on mainnet = %v", err)
	}
	r.said = append(r.said, err.Error())
	if err := r.delist(open); !errors.Is(err, ErrWrongChain) {
		t.Errorf("Delist on mainnet = %v", err)
	}
	if n := len(r.chain.methods); n != 2 {
		t.Errorf("%d calls on the wrong chain, want the two chain ID questions: %v", n, r.chain.methods)
	}

	// A node that cannot be asked is another matter than a wrong chain.
	r.chain.set(func() { r.chain.down = true })
	err = r.CheckChain(context.Background())
	if err == nil || errors.Is(err, ErrWrongChain) || !strings.Contains(err.Error(), "could not be asked") {
		t.Errorf("CheckChain with the RPC down = %v", err)
	}
	r.said = append(r.said, err.Error())

	// Sepolia, once seen, is not asked for again.
	r.chain.set(func() { r.chain.down, r.chain.chainID = false, SepoliaChainID })
	for range 3 {
		if err := r.CheckChain(context.Background()); err != nil {
			t.Fatal(err)
		}
	}
	if n := r.chain.called("eth_chainId"); n != 4 {
		t.Errorf("eth_chainId was asked %d times, want 4", n)
	}
}

// Errors that pass through the RPC client carry its URL; what the delister
// returns must not.
func TestErrorsDoNotCarryTheRPCURL(t *testing.T) {
	r := newRig(t, nil)
	if err := r.CheckChain(context.Background()); err != nil {
		t.Fatal(err)
	}
	r.chain.set(func() { r.chain.down = true })
	err := r.delist(open)
	if err == nil || !strings.Contains(err.Error(), "502") {
		t.Fatalf("Delist with the RPC down = %v", err)
	}
	// A host nobody listens on: the transport's error names the whole URL.
	dead, err := New(Options{
		RPCURL: "http://127.0.0.1:1/v3/" + rpcSecret, UniversalResolver: DefaultUniversalResolver, Key: testKey,
		Transactions: newTable(), Log: slog.New(slog.NewTextHandler(io.Discard, nil)),
	})
	if err != nil {
		t.Fatal(err)
	}
	defer dead.Close()
	err = dead.CheckChain(context.Background())
	if err == nil || strings.Contains(err.Error(), rpcSecret) || !strings.Contains(err.Error(), "127.0.0.1:1") {
		t.Errorf("CheckChain against a dead host = %v", err)
	}
}

func TestResolverMustBeAContract(t *testing.T) {
	r := newRig(t, func(o *Options) {
		// A Universal Resolver address nothing answers at.
		o.UniversalResolver = "0x000000000000000000000000000000000000dEaD"
	})
	if _, err := r.Resolver(context.Background(), open); err == nil {
		t.Error("a resolver was found through an address that is not the Universal Resolver")
	}
	r = newRig(t, nil)
	got, err := r.Resolver(context.Background(), open)
	if err != nil || got != resolverAddress {
		t.Errorf("Resolver = %s, %v", got, err)
	}
	if status, err := r.Text(context.Background(), "nobody.providers.probono.eth", StatusKey, nil); err != nil || status != "" {
		t.Errorf("an unset record = %q, %v", status, err)
	}
}
