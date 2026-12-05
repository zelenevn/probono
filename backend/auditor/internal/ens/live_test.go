package ens

import (
	"bytes"
	"context"
	"encoding/hex"
	"errors"
	"io"
	"log/slog"
	"net/http"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/ethereum/go-ethereum/common"
	"github.com/ethereum/go-ethereum/crypto"
)

// readOnly lets no transaction through, whatever the code under test does.
type readOnly struct {
	t     *testing.T
	calls map[string]int
}

func (r *readOnly) RoundTrip(req *http.Request) (*http.Response, error) {
	body, err := io.ReadAll(req.Body)
	if err != nil {
		return nil, err
	}
	for _, method := range []string{"eth_chainId", "eth_call", "eth_getCode", "eth_estimateGas", "eth_getBalance",
		"eth_getTransactionCount", "eth_gasPrice", "eth_maxPriorityFeePerGas", "eth_sendRawTransaction", "eth_sendTransaction"} {
		if bytes.Contains(body, []byte(`"`+method+`"`)) {
			r.calls[method]++
		}
	}
	if bytes.Contains(body, []byte("eth_send")) {
		r.t.Error("the live test tried to send a transaction")
		return nil, errors.New("the live test sends nothing")
	}
	req.Body = io.NopCloser(bytes.NewReader(body))
	return http.DefaultTransport.RoundTrip(req)
}

// noTransactions fails the test if a transaction hash is ever saved: that
// is the step right before sending.
type noTransactions struct{ t *testing.T }

func (noTransactions) ActionTx(context.Context, string, string) (string, time.Time, error) {
	return "", time.Time{}, nil
}

func (n noTransactions) SaveActionTx(_ context.Context, provider, _, hash string) error {
	n.t.Errorf("the live test got as far as saving a transaction for %s", provider)
	return errors.New("the live test sends nothing")
}

func (noTransactions) ClearActionTx(context.Context, string, string) error { return nil }

// TestLiveSepolia reads the deployed ENS records on Ethereum Sepolia and
// simulates the delisting write. It sends nothing: the key is made up on
// the spot and holds no ETH and no role, and the HTTP client refuses any
// eth_send call. It runs only when AUDITOR_TEST_SEPOLIA_RPC_URL names a
// Sepolia RPC:
//
//	AUDITOR_TEST_SEPOLIA_RPC_URL=https://ethereum-sepolia-rpc.publicnode.com go test -run TestLiveSepolia -v ./internal/ens
func TestLiveSepolia(t *testing.T) {
	rpcURL := os.Getenv("AUDITOR_TEST_SEPOLIA_RPC_URL")
	if rpcURL == "" {
		t.Skip("AUDITOR_TEST_SEPOLIA_RPC_URL is not set")
	}
	// The operator of probono.eth, which holds every write role on the
	// resolver (packages/shared/config/probono.json, ens.operator).
	operator := common.HexToAddress("0xA166AB3eA874981B6758D110F7640aDa73974824")
	// What the README of ens/ documents as the resolver today. Only logged:
	// the code never stores a resolver.
	documented := common.HexToAddress("0xDc976B182674c836472a8b5cf9E7381115CC0dA6")

	throwaway, err := crypto.GenerateKey()
	if err != nil {
		t.Fatal(err)
	}
	transport := &readOnly{t: t, calls: map[string]int{}}
	d, err := New(Options{
		RPCURL: rpcURL, UniversalResolver: DefaultUniversalResolver,
		Key:          hex.EncodeToString(crypto.FromECDSA(throwaway)),
		Transactions: noTransactions{t},
		Log:          slog.New(slog.NewTextHandler(io.Discard, nil)),
		HTTP:         &http.Client{Transport: transport, Timeout: 30 * time.Second},
	})
	if err != nil {
		t.Fatal(err)
	}
	defer d.Close()
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Minute)
	defer cancel()

	if err := d.CheckChain(ctx); err != nil {
		t.Fatalf("the RPC is not Sepolia: %v", err)
	}
	t.Logf("chain ID %d through %s; Universal Resolver %s", SepoliaChainID, d.RPCHost(), d.UniversalResolver())

	// The resolver in use now, found through the Universal Resolver; it is
	// a contract (Resolver checks its code).
	resolver, err := d.Resolver(ctx, retired)
	if err != nil {
		t.Fatal(err)
	}
	t.Logf("resolver of %s: %s (documented: %s, same: %v)", retired, resolver, documented, resolver == documented)
	if other, err := d.Resolver(ctx, open); err != nil || other != resolver {
		t.Errorf("resolver of %s = %s, %v", open, other, err)
	}

	for name, want := range map[string]string{retired: "delisted", open: "active"} {
		status, err := d.Text(ctx, name, StatusKey, nil)
		if err != nil || status != want {
			t.Errorf("status of %s = %q, %v; want %q", name, status, err, want)
		}
		t.Logf("status of %s: %q", name, status)
	}
	// A name with no records reads as unset, not as an error.
	if status, err := d.Text(ctx, "nobody-by-this-name.providers.probono.eth", StatusKey, nil); err != nil || status != "" {
		t.Errorf("status of a name without records = %q, %v", status, err)
	}

	// The write, simulated: the operator may, a stranger may not.
	if err := d.Simulate(ctx, operator, resolver, open); err != nil {
		t.Errorf("simulating setText(%s, status, delisted) from the operator %s: %v", open, operator, err)
	} else {
		t.Logf("simulation from the operator %s: ok", operator)
	}
	err = d.Simulate(ctx, d.Address(), resolver, open)
	if !MissingRole(err) {
		t.Errorf("simulating from the throwaway address %s = %v, want the missing-role revert %s", d.Address(), err, MissingRoleSelector)
	} else {
		t.Logf("simulation from the throwaway address %s: reverts with %s (missing role)", d.Address(), MissingRoleSelector)
	}

	// The whole action, as the auditor runs it. Already delisted: done,
	// nothing sent. Not delisted, from an address without the role: the
	// missing role is reported, nothing sent.
	if err := d.Delist(ctx, retired); err != nil {
		t.Errorf("Delist of a name that is delisted: %v", err)
	}
	err = d.Delist(ctx, open)
	if err == nil || !strings.Contains(err.Error(), "missing role") || !strings.Contains(err.Error(), d.Address().Hex()) ||
		!strings.Contains(err.Error(), "role 0x10") ||
		!strings.Contains(err.Error(), resolver.Hex()) {
		t.Errorf("Delist from the throwaway address = %v", err)
	} else {
		t.Logf("Delist from the throwaway address: %v", err)
	}
	if status, err := d.Text(ctx, open, StatusKey, nil); err != nil || status != "active" {
		t.Errorf("status of %s after the test = %q, %v", open, status, err)
	}
	if transport.calls["eth_sendRawTransaction"]+transport.calls["eth_sendTransaction"] != 0 {
		t.Errorf("calls = %v", transport.calls)
	}
	t.Logf("RPC calls: %v", transport.calls)
}
