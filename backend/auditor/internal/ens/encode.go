// Package ens writes a provider's delisting to ENS on Ethereum Sepolia: the
// text record status=delisted on the provider's name, signed with the
// auditor's own key.
//
// It follows docs/decisions/0002-ens-v2-records.md, the procedure that works
// on the deployed resolver: the resolver is looked up through the Universal
// Resolver each time and never stored; the setter takes the DNS-encoded
// name; the call is simulated before it is sent; the gas limit is set
// explicitly; the record is read back before the write counts as done.
//
// It is the only package that holds the ENS key. No error it returns and no
// line it logs contains the key or any part of it.
package ens

import (
	"errors"
	"fmt"
	"strings"

	"github.com/ethereum/go-ethereum/accounts/abi"
	"github.com/ethereum/go-ethereum/common"
	"github.com/ethereum/go-ethereum/crypto"
)

const (
	// SepoliaChainID is the only chain a transaction is ever signed for.
	SepoliaChainID = 11155111
	// DefaultUniversalResolver is the Universal Resolver on Sepolia: the
	// address viem 2.58.8 (the version packages/shared pins) has in its
	// sepolia chain definition. It is the one address that is configured;
	// every resolver is found through it.
	DefaultUniversalResolver = "0xeEeEEEeE14D718C2B47D9923Deab1335E144EeEe"
	// DefaultRPCURL is the public Sepolia RPC packages/shared reads through.
	DefaultRPCURL = "https://ethereum-sepolia-rpc.publicnode.com"

	// StatusKey and Delisted are the record a delisting writes.
	StatusKey = "status"
	Delisted  = "delisted"

	// SetTextSelector is setText(bytes name, string key, string value) on
	// the deployed PermissionedResolver. Its setters take the DNS-encoded
	// name, not the node hash.
	SetTextSelector = "0xc7279f88"
	// MissingRoleSelector is the custom error the resolver reverts with when
	// the sender does not hold the write role.
	MissingRoleSelector = "0x4b27a133"

	// localBatchGateway is the gateway list viem passes to the Universal
	// Resolver: no gateway outside the node.
	localBatchGateway = "x-batch-gateway:true"
)

// contracts are the four functions this package calls.
var contracts = mustABI(`[
  {"type":"function","name":"findResolver","stateMutability":"view",
   "inputs":[{"name":"name","type":"bytes"}],
   "outputs":[{"name":"resolver","type":"address"},{"name":"node","type":"bytes32"},{"name":"offset","type":"uint256"}]},
  {"type":"function","name":"resolveWithGateways","stateMutability":"view",
   "inputs":[{"name":"name","type":"bytes"},{"name":"data","type":"bytes"},{"name":"gateways","type":"string[]"}],
   "outputs":[{"name":"result","type":"bytes"},{"name":"resolver","type":"address"}]},
  {"type":"function","name":"text","stateMutability":"view",
   "inputs":[{"name":"node","type":"bytes32"},{"name":"key","type":"string"}],
   "outputs":[{"name":"value","type":"string"}]},
  {"type":"function","name":"setText","stateMutability":"nonpayable",
   "inputs":[{"name":"name","type":"bytes"},{"name":"key","type":"string"},{"name":"value","type":"string"}],
   "outputs":[]}
]`)

func mustABI(definition string) abi.ABI {
	parsed, err := abi.JSON(strings.NewReader(definition))
	if err != nil {
		panic(err)
	}
	return parsed
}

// DNSEncode returns a name in DNS wire format: each label behind its length,
// then a zero byte. "a.eth" is 01 'a' 03 'e' 't' 'h' 00. The names the
// auditor writes are the registry's provider names, lowercase ASCII, so no
// ENS normalisation is needed; a name it would change is refused.
func DNSEncode(name string) ([]byte, error) {
	if name == "" {
		return nil, errors.New("ens: empty name")
	}
	var out []byte
	for _, label := range strings.Split(name, ".") {
		if label == "" || len(label) > 63 {
			return nil, fmt.Errorf("ens: %q has a label that is empty or longer than 63 bytes", name)
		}
		for _, c := range []byte(label) {
			if !(c >= 'a' && c <= 'z') && !(c >= '0' && c <= '9') && c != '-' {
				return nil, fmt.Errorf("ens: %q is not a lowercase ASCII name", name)
			}
		}
		out = append(out, byte(len(label)))
		out = append(out, label...)
	}
	return append(out, 0), nil
}

// Namehash is the ENS node of a name (ENSIP-1).
func Namehash(name string) common.Hash {
	var node common.Hash
	if name == "" {
		return node
	}
	labels := strings.Split(name, ".")
	for i := len(labels) - 1; i >= 0; i-- {
		node = crypto.Keccak256Hash(node[:], crypto.Keccak256([]byte(labels[i])))
	}
	return node
}

// SetTextCall is the calldata that sets one text record of a name on the
// deployed resolver.
func SetTextCall(name, key, value string) ([]byte, error) {
	encoded, err := DNSEncode(name)
	if err != nil {
		return nil, err
	}
	return contracts.Pack("setText", encoded, key, value)
}

// DelistCall is the calldata of a delisting: status=delisted.
func DelistCall(name string) ([]byte, error) {
	return SetTextCall(name, StatusKey, Delisted)
}

// findResolverCall asks the Universal Resolver which resolver a name uses.
func findResolverCall(name string) ([]byte, error) {
	encoded, err := DNSEncode(name)
	if err != nil {
		return nil, err
	}
	return contracts.Pack("findResolver", encoded)
}

// textCall asks the Universal Resolver for a text record, the way viem's
// getEnsText does.
func textCall(name, key string) ([]byte, error) {
	encoded, err := DNSEncode(name)
	if err != nil {
		return nil, err
	}
	inner, err := contracts.Pack("text", Namehash(name), key)
	if err != nil {
		return nil, err
	}
	return contracts.Pack("resolveWithGateways", encoded, inner, []string{localBatchGateway})
}

// decodeResolver reads the answer of findResolver.
func decodeResolver(result []byte) (common.Address, error) {
	values, err := contracts.Unpack("findResolver", result)
	if err != nil {
		return common.Address{}, errors.New("ens: the Universal Resolver's findResolver answer cannot be read")
	}
	return values[0].(common.Address), nil
}

// decodeText reads the answer of resolveWithGateways for a text record. An
// empty answer is an unset record.
func decodeText(result []byte) (string, error) {
	values, err := contracts.Unpack("resolveWithGateways", result)
	if err != nil {
		return "", errors.New("ens: the Universal Resolver's answer cannot be read")
	}
	inner := values[0].([]byte)
	if len(inner) == 0 {
		return "", nil
	}
	text, err := contracts.Unpack("text", inner)
	if err != nil {
		return "", errors.New("ens: the resolver's text answer cannot be read")
	}
	return text[0].(string), nil
}
