// Package hcs posts messages to a Hedera Consensus Service topic from the
// auditor's own account, and asks the Mirror Node what became of them.
// Adapted from backend/provider-gateway/internal/hcs.
//
// It is the only package that holds the auditor's private key. No error it
// returns contains the key or any part of it.
package hcs

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"regexp"
	"strings"
	"time"

	hiero "github.com/hiero-ledger/hiero-sdk-go/v2/sdk"

	"github.com/zelenevn/probono/backend/auditor/internal/outbox"
	"github.com/zelenevn/probono/packages/shared"
)

const (
	maxBodyBytes = 1 << 20
	// One request to a consensus node, and how many nodes are tried.
	requestTimeout = 30 * time.Second
	maxAttempts    = 3
)

type Options struct {
	Network   string // "hedera:testnet", "hedera:mainnet" or "hedera:previewnet"
	Account   string // the auditor's account, which signs and pays the fee
	Key       string // its private key: hex, raw or DER, with or without 0x
	Topic     string
	MirrorURL string
	// HTTP is the client for the Mirror Node; http.DefaultClient when nil.
	HTTP *http.Client
}

type Client struct {
	sdk       *hiero.Client
	account   hiero.AccountID
	topic     hiero.TopicID
	mirrorURL string
	hc        *http.Client
}

// New checks that the key is the account's key, by comparing the public key
// it derives with the one the Mirror Node shows for the account, and returns
// a client that posts to the topic. A wrong key would otherwise show only at
// the first verdict, as a message that can never be posted.
func New(ctx context.Context, opt Options) (*Client, error) {
	var sdk *hiero.Client
	switch opt.Network {
	case "hedera:testnet":
		sdk = hiero.ClientForTestnet()
	case "hedera:mainnet":
		sdk = hiero.ClientForMainnet()
	case "hedera:previewnet":
		sdk = hiero.ClientForPreviewnet()
	default:
		return nil, errors.New("hcs: posting needs the network hedera:testnet, hedera:mainnet or hedera:previewnet")
	}
	c := &Client{sdk: sdk, mirrorURL: strings.TrimRight(opt.MirrorURL, "/"), hc: opt.HTTP}
	if c.hc == nil {
		c.hc = http.DefaultClient
	}
	var err error
	if c.account, err = hiero.AccountIDFromString(opt.Account); err != nil {
		sdk.Close()
		return nil, errors.New("hcs: malformed account ID")
	}
	if c.topic, err = hiero.TopicIDFromString(opt.Topic); err != nil {
		sdk.Close()
		return nil, errors.New("hcs: malformed topic ID")
	}
	accountKey, err := c.accountKey(ctx, opt.Account)
	if err != nil {
		sdk.Close()
		return nil, err
	}
	key, ok := matchingKey(opt.Key, accountKey)
	if !ok {
		sdk.Close()
		return nil, fmt.Errorf("hcs: the private key is not the key of account %s", opt.Account)
	}
	sdk.SetOperator(c.account, key)
	sdk.SetRequestTimeout(requestTimeout)
	sdk.SetMaxAttempts(maxAttempts)
	// An expired attempt must stay expired: the outbox decides when a new
	// transaction ID is safe.
	sdk.SetDefaultRegenerateTransactionIDs(false)
	return c, nil
}

func (c *Client) Close() error {
	return c.sdk.Close()
}

// matchingKey reads the private key in each form the text allows and returns
// the one whose public key is the account's. A raw hex key does not say
// whether it is ED25519 or ECDSA, so both are tried.
func matchingKey(text, accountKey string) (hiero.PrivateKey, bool) {
	text = strings.TrimPrefix(strings.TrimSpace(text), "0x")
	for _, parse := range []func(string) (hiero.PrivateKey, error){
		hiero.PrivateKeyFromStringDer,
		hiero.PrivateKeyFromStringECDSA,
		hiero.PrivateKeyFromStringEd25519,
	} {
		key, err := parse(text)
		if err != nil {
			continue
		}
		if strings.EqualFold(key.PublicKey().StringRaw(), accountKey) {
			return key, true
		}
	}
	return hiero.PrivateKey{}, false
}

var hexKey = regexp.MustCompile(`^[0-9a-fA-F]{64,66}$`)

// accountKey returns the account's public key as raw hex. An account with a
// key list or a threshold key is refused: one key cannot sign for it.
func (c *Client) accountKey(ctx context.Context, account string) (string, error) {
	var body struct {
		Key *struct {
			Type string `json:"_type"`
			Key  string `json:"key"`
		} `json:"key"`
	}
	status, err := c.getJSON(ctx, "/api/v1/accounts/"+account+"?transactions=false", &body)
	switch {
	case err != nil:
		return "", fmt.Errorf("hcs: the Mirror Node could not be asked for the key of account %s: %w", account, err)
	case status == http.StatusNotFound:
		return "", fmt.Errorf("hcs: the Mirror Node does not know account %s", account)
	case status != http.StatusOK:
		return "", fmt.Errorf("hcs: the Mirror Node answered %d for account %s", status, account)
	case body.Key == nil:
		return "", fmt.Errorf("hcs: account %s has no key", account)
	case (body.Key.Type != "ED25519" && body.Key.Type != "ECDSA_SECP256K1") || !hexKey.MatchString(body.Key.Key):
		return "", fmt.Errorf("hcs: account %s does not have a single ED25519 or ECDSA key", account)
	}
	return body.Key.Key, nil
}

// getJSON decodes a 200 body into v and returns the status. A body that is
// not JSON is an error; a non-200 status is not.
func (c *Client) getJSON(ctx context.Context, path string, v any) (int, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, c.mirrorURL+path, nil)
	if err != nil {
		return 0, err
	}
	resp, err := c.hc.Do(req)
	if err != nil {
		return 0, err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		io.Copy(io.Discard, io.LimitReader(resp.Body, maxBodyBytes))
		return resp.StatusCode, nil
	}
	raw, err := io.ReadAll(io.LimitReader(resp.Body, maxBodyBytes+1))
	if err != nil {
		return 0, err
	}
	if len(raw) > maxBodyBytes {
		return 0, errors.New("response is too large")
	}
	if err := json.Unmarshal(raw, v); err != nil {
		return 0, errors.New("response is not the expected JSON")
	}
	return resp.StatusCode, nil
}

// NewAttempt implements outbox.Ledger.
func (c *Client) NewAttempt() (string, time.Time) {
	id := hiero.TransactionIDGenerate(c.account)
	return id.String(), *id.ValidStart
}

// Submit implements outbox.Ledger: it sends the message in one transaction
// with the given ID and waits for its receipt. The SDK calls take no context;
// they are bounded by the client's request timeout and attempts instead.
func (c *Client) Submit(_ context.Context, id string, message []byte) (uint64, error) {
	txID, err := hiero.TransactionIdFromString(id)
	if err != nil {
		return 0, errors.New("hcs: malformed transaction ID")
	}
	tx, err := hiero.NewTopicMessageSubmitTransaction().
		SetTopicID(c.topic).
		SetMessage(message).
		SetMaxChunks(1).
		SetTransactionID(txID).
		FreezeWith(c.sdk)
	if err != nil {
		return 0, fmt.Errorf("hcs: build: %w", err)
	}
	resp, err := tx.Execute(c.sdk)
	if err != nil {
		return 0, fmt.Errorf("hcs: submit: %w", err)
	}
	result, err := resp.SetValidateStatus(true).GetReceipt(c.sdk)
	if err != nil {
		return 0, fmt.Errorf("hcs: receipt: %w", err)
	}
	return result.TopicSequenceNumber, nil
}

// Lookup implements outbox.Ledger. The sequence number of a posted message
// is read from the topic by its consensus time; when that read fails the
// message is still reported posted, with sequence 0.
func (c *Client) Lookup(ctx context.Context, id string) (outbox.State, uint64, error) {
	mirrorID, err := shared.ToMirrorTxID(id)
	if err != nil {
		return outbox.Unknown, 0, errors.New("hcs: malformed transaction ID")
	}
	var body struct {
		Transactions []struct {
			Result             string `json:"result"`
			ConsensusTimestamp string `json:"consensus_timestamp"`
		} `json:"transactions"`
	}
	status, err := c.getJSON(ctx, "/api/v1/transactions/"+mirrorID, &body)
	switch {
	case err != nil:
		return outbox.Unknown, 0, fmt.Errorf("hcs: mirror: %w", err)
	case status == http.StatusNotFound:
		return outbox.Unknown, 0, nil
	case status != http.StatusOK:
		return outbox.Unknown, 0, fmt.Errorf("hcs: the Mirror Node answered %d", status)
	}
	state := outbox.Unknown
	for _, tx := range body.Transactions {
		switch tx.Result {
		case "SUCCESS":
			return outbox.Posted, c.sequence(ctx, tx.ConsensusTimestamp), nil
		case "DUPLICATE_TRANSACTION":
			// The record of a second submission; the first one decides.
		default:
			state = outbox.Failed
		}
	}
	return state, 0, nil
}

var consensusTimestamp = regexp.MustCompile(`^[0-9]{1,19}\.[0-9]{9}$`)

// sequence is the topic sequence number of the message that reached
// consensus at the given time, or 0 when the Mirror Node does not say.
func (c *Client) sequence(ctx context.Context, timestamp string) uint64 {
	if !consensusTimestamp.MatchString(timestamp) {
		return 0
	}
	var body struct {
		SequenceNumber uint64 `json:"sequence_number"`
	}
	if status, err := c.getJSON(ctx, "/api/v1/topics/messages/"+timestamp, &body); err != nil || status != http.StatusOK {
		return 0
	}
	return body.SequenceNumber
}
