package hcs

import (
	"context"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	hiero "github.com/hiero-ledger/hiero-sdk-go/v2/sdk"

	"github.com/zelenevn/probono/backend/auditor/internal/outbox"
	"github.com/zelenevn/probono/packages/shared"
)

func TestMatchingKey(t *testing.T) {
	ecdsa, err := hiero.PrivateKeyGenerateEcdsa()
	if err != nil {
		t.Fatal(err)
	}
	ed, err := hiero.PrivateKeyGenerateEd25519()
	if err != nil {
		t.Fatal(err)
	}
	for name, key := range map[string]hiero.PrivateKey{"ECDSA": ecdsa, "ED25519": ed} {
		public := key.PublicKey().StringRaw()
		for form, text := range map[string]string{
			"raw":           key.StringRaw(),
			"DER":           key.StringDer(),
			"raw with 0x":   "0x" + key.StringRaw(),
			"padded, upper": "  " + strings.ToUpper(key.StringRaw()) + "\n",
		} {
			got, ok := matchingKey(text, strings.ToUpper(public))
			if !ok || got.PublicKey().StringRaw() != public {
				t.Errorf("%s %s: not matched", name, form)
			}
		}
	}
	// A valid key of another account, and text that is no key.
	if _, ok := matchingKey(ecdsa.StringRaw(), ed.PublicKey().StringRaw()); ok {
		t.Error("a key was matched to another account's public key")
	}
	for _, text := range []string{"", "not a key", "0x", strings.Repeat("z", 64)} {
		if _, ok := matchingKey(text, ecdsa.PublicKey().StringRaw()); ok {
			t.Errorf("%q was read as the account's key", text)
		}
	}
}

// mirror is a Mirror Node that knows one account and some transactions.
type mirror struct {
	account string            // body for /accounts/0.0.5005, or empty for 404
	txs     map[string]string // Mirror Node transaction ID -> body
	// messages are the bodies for /topics/messages/<consensus timestamp>.
	messages map[string]string
	status   int // when not zero, every answer has it
}

func (m *mirror) start(t *testing.T) string {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if m.status != 0 {
			w.WriteHeader(m.status)
			return
		}
		body := ""
		if r.URL.Path == "/api/v1/accounts/0.0.5005" {
			body = m.account
		} else if id, ok := strings.CutPrefix(r.URL.Path, "/api/v1/transactions/"); ok {
			body = m.txs[id]
		} else if at, ok := strings.CutPrefix(r.URL.Path, "/api/v1/topics/messages/"); ok {
			body = m.messages[at]
		}
		if body == "" {
			http.NotFound(w, r)
			return
		}
		fmt.Fprint(w, body)
	}))
	t.Cleanup(srv.Close)
	return srv.URL
}

func accountBody(typ, key string) string {
	return fmt.Sprintf(`{"account":"0.0.5005","key":{"_type":%q,"key":%q}}`, typ, key)
}

func TestNewChecksTheKey(t *testing.T) {
	key, err := hiero.PrivateKeyGenerateEcdsa()
	if err != nil {
		t.Fatal(err)
	}
	other, _ := hiero.PrivateKeyGenerateEcdsa()
	public := key.PublicKey().StringRaw()
	secret := key.StringRaw()

	tests := []struct {
		name    string
		mirror  mirror
		edit    func(*Options)
		wantErr string
	}{
		{name: "the account's key", mirror: mirror{account: accountBody("ECDSA_SECP256K1", public)}},
		{name: "another account's key", mirror: mirror{account: accountBody("ECDSA_SECP256K1", other.PublicKey().StringRaw())},
			wantErr: "is not the key of account 0.0.5005"},
		{name: "not a key", mirror: mirror{account: accountBody("ECDSA_SECP256K1", public)},
			edit: func(o *Options) { o.Key = "not-a-key-" + secret[:20] }, wantErr: "is not the key of account"},
		{name: "key list", mirror: mirror{account: accountBody("ProtobufEncoded", "0a2212200aa8e21064c61eab86e2a9c164565b4e7a9a4146106e0a6cd03a8c395a110e92")},
			wantErr: "does not have a single ED25519 or ECDSA key"},
		{name: "account without a key", mirror: mirror{account: `{"account":"0.0.5005","key":null}`}, wantErr: "has no key"},
		{name: "unknown account", mirror: mirror{}, wantErr: "does not know account"},
		{name: "mirror down", mirror: mirror{status: http.StatusBadGateway}, wantErr: "answered 502"},
		{name: "mirror answers HTML", mirror: mirror{account: "<html>"}, wantErr: "could not be asked"},
		{name: "unknown network", mirror: mirror{account: accountBody("ECDSA_SECP256K1", public)},
			edit: func(o *Options) { o.Network = "hedera:local" }, wantErr: "needs the network"},
		{name: "malformed topic", mirror: mirror{account: accountBody("ECDSA_SECP256K1", public)},
			edit: func(o *Options) { o.Topic = "receipts" }, wantErr: "malformed topic ID"},
	}
	for _, tt := range tests {
		opt := Options{Network: "hedera:testnet", Account: "0.0.5005", Key: secret, Topic: "0.0.7007", MirrorURL: tt.mirror.start(t) + "/"}
		if tt.edit != nil {
			tt.edit(&opt)
		}
		c, err := New(context.Background(), opt)
		if c != nil {
			c.Close()
		}
		switch {
		case tt.wantErr == "" && err != nil:
			t.Errorf("%s: %v", tt.name, err)
		case tt.wantErr != "" && (err == nil || !strings.Contains(err.Error(), tt.wantErr)):
			t.Errorf("%s: err = %v, want %q", tt.name, err, tt.wantErr)
		}
		if err != nil && (strings.Contains(err.Error(), secret) || strings.Contains(err.Error(), secret[:20])) {
			t.Errorf("%s: the error holds the key: %v", tt.name, err)
		}
	}
}

func TestLookupAndAttempt(t *testing.T) {
	key, err := hiero.PrivateKeyGenerateEd25519()
	if err != nil {
		t.Fatal(err)
	}
	m := mirror{account: accountBody("ED25519", key.PublicKey().StringRaw()), txs: map[string]string{}}
	c, err := New(context.Background(), Options{Network: "hedera:testnet", Account: "0.0.5005", Key: key.StringDer(), Topic: "0.0.7007", MirrorURL: m.start(t)})
	if err != nil {
		t.Fatal(err)
	}
	defer c.Close()

	id, validStart := c.NewAttempt()
	mirrorID, err := shared.ToMirrorTxID(id)
	if err != nil || !strings.HasPrefix(id, "0.0.5005@") || validStart.IsZero() {
		t.Fatalf("NewAttempt = %q, %v", id, validStart)
	}
	if other, _ := c.NewAttempt(); other == id {
		t.Error("two attempts share an ID")
	}

	m.messages = map[string]string{"1796402580.373057825": `{"sequence_number":42,"topic_id":"0.0.7007"}`}
	tests := []struct {
		name, body string
		want       outbox.State
		sequence   uint64
	}{
		{"not shown", "", outbox.Unknown, 0},
		{"posted", `{"transactions":[{"result":"SUCCESS"}]}`, outbox.Posted, 0},
		{"posted, with its place on the topic", `{"transactions":[{"result":"SUCCESS","consensus_timestamp":"1796402580.373057825"}]}`, outbox.Posted, 42},
		{"posted, the topic message not shown yet", `{"transactions":[{"result":"SUCCESS","consensus_timestamp":"1796402581.000000001"}]}`, outbox.Posted, 0},
		{"posted, with the record of a second submission", `{"transactions":[{"result":"DUPLICATE_TRANSACTION"},{"result":"SUCCESS"}]}`, outbox.Posted, 0},
		{"refused at consensus", `{"transactions":[{"result":"INVALID_TOPIC_ID"}]}`, outbox.Failed, 0},
		{"only the second submission shown", `{"transactions":[{"result":"DUPLICATE_TRANSACTION"}]}`, outbox.Unknown, 0},
		{"empty list", `{"transactions":[]}`, outbox.Unknown, 0},
	}
	for _, tt := range tests {
		m.txs[mirrorID] = tt.body
		got, sequence, err := c.Lookup(context.Background(), id)
		if err != nil || got != tt.want || sequence != tt.sequence {
			t.Errorf("%s: Lookup = %v, %d, %v; want %v, %d", tt.name, got, sequence, err, tt.want, tt.sequence)
		}
	}

	// No answer is not "lost": the outbox must keep the attempt.
	m.txs[mirrorID] = "<html>"
	if _, _, err := c.Lookup(context.Background(), id); err == nil {
		t.Error("an unreadable answer gave no error")
	}
	m.status = http.StatusTooManyRequests
	if _, _, err := c.Lookup(context.Background(), id); err == nil {
		t.Error("a 429 gave no error")
	}
	if _, _, err := c.Lookup(context.Background(), "nonsense"); err == nil {
		t.Error("a malformed ID gave no error")
	}
}
