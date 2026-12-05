package ens

import (
	"bytes"
	"encoding/hex"
	"strings"
	"testing"

	"github.com/ethereum/go-ethereum/common"
	"github.com/ethereum/go-ethereum/common/hexutil"
	"github.com/ethereum/go-ethereum/crypto"
)

const (
	retired = "retired-node.providers.probono.eth"
	open    = "open-models.providers.probono.eth"
)

func TestDNSEncode(t *testing.T) {
	tests := []struct{ name, want string }{
		{"eth", "\x03eth\x00"},
		{"a.eth", "\x01a\x03eth\x00"},
		{"probono.eth", "\x07probono\x03eth\x00"},
		{retired, "\x0cretired-node\x09providers\x07probono\x03eth\x00"},
		{strings.Repeat("a", 63) + ".eth", "\x3f" + strings.Repeat("a", 63) + "\x03eth\x00"},
	}
	for _, tt := range tests {
		got, err := DNSEncode(tt.name)
		if err != nil || string(got) != tt.want {
			t.Errorf("DNSEncode(%q) = %q, %v; want %q", tt.name, got, err, tt.want)
		}
	}
	for _, bad := range []string{
		"", ".eth", "a..eth", "a.eth.", strings.Repeat("a", 64) + ".eth",
		// Names ENS normalisation would change, or that are not hostnames.
		"Node.eth", "nödé.eth", "a b.eth", "a_b.eth", "a\x00.eth",
	} {
		if got, err := DNSEncode(bad); err == nil {
			t.Errorf("DNSEncode(%q) = %q, want an error", bad, got)
		}
	}
}

func TestNamehash(t *testing.T) {
	// The vectors of ENSIP-1.
	for name, want := range map[string]string{
		"":        "0x0000000000000000000000000000000000000000000000000000000000000000",
		"eth":     "0x93cdeb708b7545dc668eb9280176169d1c33cfd8ed6f04690a0bcc88a93fc4ae",
		"foo.eth": "0xde9b09fd7c5f901e23a3f19fecc54828e9c848539801e86591bd9801b019f84f",
	} {
		if got := Namehash(name).Hex(); got != want {
			t.Errorf("Namehash(%q) = %s, want %s", name, got, want)
		}
	}
}

func TestDelistCall(t *testing.T) {
	data, err := DelistCall(retired)
	if err != nil {
		t.Fatal(err)
	}
	// The selector the deployed resolver has: setText(bytes,string,string).
	if got := hexutil.Encode(data[:4]); got != SetTextSelector {
		t.Errorf("selector = %s, want %s", got, SetTextSelector)
	}
	if want := crypto.Keccak256([]byte("setText(bytes,string,string)"))[:4]; !bytes.Equal(data[:4], want) {
		t.Errorf("SetTextSelector is not the selector of setText(bytes,string,string): %x", want)
	}
	// It decodes back to the DNS-encoded name, the key and the value.
	values, err := contracts.Methods["setText"].Inputs.Unpack(data[4:])
	if err != nil {
		t.Fatal(err)
	}
	wantName, _ := DNSEncode(retired)
	if !bytes.Equal(values[0].([]byte), wantName) || values[1] != "status" || values[2] != "delisted" {
		t.Errorf("decoded = %q, %q, %q", values[0], values[1], values[2])
	}
	// Not the node hash: the old setText(bytes32,string,string) reverts on
	// this resolver.
	if bytes.Contains(data, Namehash(retired).Bytes()) {
		t.Error("the calldata carries the node hash")
	}

	// Byte for byte what viem's encodeFunctionData gives for
	// setText(packetToBytes('a.eth'), 'status', 'delisted').
	short, _ := DelistCall("a.eth")
	want := "c7279f88" +
		"0000000000000000000000000000000000000000000000000000000000000060" +
		"00000000000000000000000000000000000000000000000000000000000000a0" +
		"00000000000000000000000000000000000000000000000000000000000000e0" +
		"0000000000000000000000000000000000000000000000000000000000000007" +
		"0161036574680000000000000000000000000000000000000000000000000000" +
		"0000000000000000000000000000000000000000000000000000000000000006" +
		"7374617475730000000000000000000000000000000000000000000000000000" +
		"0000000000000000000000000000000000000000000000000000000000000008" +
		"64656c6973746564000000000000000000000000000000000000000000000000"
	if got := hex.EncodeToString(short); got != want {
		t.Errorf("calldata for a.eth =\n%s\nwant\n%s", got, want)
	}

	if _, err := DelistCall("Not A Name"); err == nil {
		t.Error("a name that is not one was encoded")
	}
}

func TestMissingRoleSelectorIsFourBytes(t *testing.T) {
	for _, selector := range []string{SetTextSelector, MissingRoleSelector} {
		if raw, err := hexutil.Decode(selector); err != nil || len(raw) != 4 {
			t.Errorf("%s: %v", selector, err)
		}
	}
	if !common.IsHexAddress(DefaultUniversalResolver) || common.HexToAddress(DefaultUniversalResolver).Hex() != DefaultUniversalResolver {
		t.Errorf("DefaultUniversalResolver is not a checksummed address: %s", DefaultUniversalResolver)
	}
}

func TestUniversalResolverCallsRoundTrip(t *testing.T) {
	call, err := findResolverCall(open)
	if err != nil {
		t.Fatal(err)
	}
	if want := crypto.Keccak256([]byte("findResolver(bytes)"))[:4]; !bytes.Equal(call[:4], want) {
		t.Errorf("findResolver selector = %x", call[:4])
	}
	resolver := common.HexToAddress("0xDc976B182674c836472a8b5cf9E7381115CC0dA6")
	answer, _ := contracts.Methods["findResolver"].Outputs.Pack(resolver, Namehash(open), common.Big0)
	if got, err := decodeResolver(answer); err != nil || got != resolver {
		t.Errorf("decodeResolver = %s, %v", got, err)
	}
	if _, err := decodeResolver([]byte{1, 2, 3}); err == nil {
		t.Error("a short findResolver answer was read")
	}

	call, err = textCall(open, StatusKey)
	if err != nil {
		t.Fatal(err)
	}
	if want := crypto.Keccak256([]byte("resolveWithGateways(bytes,bytes,string[])"))[:4]; !bytes.Equal(call[:4], want) {
		t.Errorf("resolveWithGateways selector = %x", call[:4])
	}
	args, err := contracts.Methods["resolveWithGateways"].Inputs.Unpack(call[4:])
	if err != nil {
		t.Fatal(err)
	}
	inner := args[1].([]byte)
	if want := crypto.Keccak256([]byte("text(bytes32,string)"))[:4]; !bytes.Equal(inner[:4], want) {
		t.Errorf("text selector = %x", inner[:4])
	}
	if !bytes.Contains(inner, Namehash(open).Bytes()) || args[2].([]string)[0] != "x-batch-gateway:true" {
		t.Errorf("text call = %x, gateways %v", inner, args[2])
	}

	for _, value := range []string{"delisted", "active", ""} {
		text, _ := contracts.Methods["text"].Outputs.Pack(value)
		answer, _ := contracts.Methods["resolveWithGateways"].Outputs.Pack(text, resolver)
		if got, err := decodeText(answer); err != nil || got != value {
			t.Errorf("decodeText(%q) = %q, %v", value, got, err)
		}
	}
	// A record that was never set comes back as no bytes at all.
	empty, _ := contracts.Methods["resolveWithGateways"].Outputs.Pack([]byte{}, resolver)
	if got, err := decodeText(empty); err != nil || got != "" {
		t.Errorf("decodeText of an unset record = %q, %v", got, err)
	}
	if _, err := decodeText([]byte{1}); err == nil {
		t.Error("a broken answer was read")
	}
}
