package main

import (
	"bytes"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	hiero "github.com/hiero-ledger/hiero-sdk-go/v2/sdk"
	"github.com/zelenevn/probono/backend/provider-gateway/internal/config"
	"github.com/zelenevn/probono/backend/provider-gateway/internal/x402"
)

const (
	upstreamKey = "sk-upstream-very-secret-test-key"
	payTo       = "0.0.11718303"
	feePayer    = "0.0.7162784"
	price       = "1000000"
	chatBody    = `{"model":"llama3.2:3b","max_tokens":100,"messages":[{"role":"user","content":"hi"}]}`
)

// backends are the three services the gateway calls, as fakes. Each field
// says how the fake answers; the counters say what the gateway asked for.
type backends struct {
	verifyStatus int
	verifyBody   string
	settleStatus int
	settleBody   string
	// mirrorResult is the result the Mirror Node shows; empty means the
	// transaction never appears.
	mirrorResult string
	// consensus is when the Mirror Node says the transaction happened.
	consensus  time.Time
	chatStatus int
	chatBody   string

	settles, chats int
}

// start runs the fakes and returns a gateway config that points at them.
func (b *backends) start(t *testing.T, txID string) config.Config {
	t.Helper()
	mirrorID := strings.NewReplacer("@", "-").Replace(txID)
	if i := strings.LastIndex(mirrorID, "."); i >= 0 {
		mirrorID = mirrorID[:i] + "-" + mirrorID[i+1:]
	}

	facilitator := http.NewServeMux()
	facilitator.HandleFunc("GET /supported", func(w http.ResponseWriter, _ *http.Request) {
		fmt.Fprintf(w, `{"kinds":[{"x402Version":2,"scheme":"exact","network":"hedera:testnet","extra":{"feePayer":%q}}]}`, feePayer)
	})
	// Both answers can quote the request, as a careless facilitator might.
	echo := func(status *int, body *string, count *int) http.HandlerFunc {
		return func(w http.ResponseWriter, r *http.Request) {
			if count != nil {
				*count++
			}
			sent, _ := io.ReadAll(r.Body)
			// Escaped, so the quote also fits inside a JSON string.
			quoted, _ := json.Marshal(string(sent))
			w.WriteHeader(*status)
			io.WriteString(w, strings.ReplaceAll(*body, "$REQUEST", string(quoted[1:len(quoted)-1])))
		}
	}
	facilitator.HandleFunc("POST /verify", echo(&b.verifyStatus, &b.verifyBody, nil))
	facilitator.HandleFunc("POST /settle", echo(&b.settleStatus, &b.settleBody, &b.settles))

	mirror := http.NewServeMux()
	mirror.HandleFunc("GET /api/v1/transactions/{id}", func(w http.ResponseWriter, r *http.Request) {
		if b.mirrorResult == "" || r.PathValue("id") != mirrorID {
			w.WriteHeader(http.StatusNotFound)
			io.WriteString(w, `{"_status":{"messages":[{"message":"Not found"}]}}`)
			return
		}
		fmt.Fprintf(w, `{"transactions":[{"transaction_id":%q,"result":%q,"nonce":0,"scheduled":false,
			"consensus_timestamp":"%d.%09d",
			"transfers":[{"account":%q,"amount":%s},{"account":"0.0.11719024","amount":-%s}],"token_transfers":[]}]}`,
			mirrorID, b.mirrorResult, b.consensus.Unix(), b.consensus.Nanosecond(), payTo, price, price)
	})

	upstream := http.NewServeMux()
	upstream.HandleFunc("GET /v1/models", func(w http.ResponseWriter, r *http.Request) {
		if got := r.Header.Get("Authorization"); got != "Bearer "+upstreamKey {
			t.Errorf("upstream got Authorization %q for the model list", got)
		}
		io.WriteString(w, `{"object":"list","data":[{"id":"llama3.2:3b","object":"model"},{"id":"unpriced","object":"model"}]}`)
	})
	upstream.HandleFunc("POST /v1/chat/completions", func(w http.ResponseWriter, r *http.Request) {
		b.chats++
		if got := r.Header.Get("Authorization"); got != "Bearer "+upstreamKey {
			t.Errorf("upstream got Authorization %q", got)
		}
		if got := r.Header.Get(x402.HeaderSignature); got != "" {
			t.Error("the payment header was forwarded to the upstream")
		}
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(b.chatStatus)
		io.WriteString(w, b.chatBody)
	})

	servers := make([]*httptest.Server, 3)
	for i, h := range []http.Handler{facilitator, mirror, upstream} {
		servers[i] = httptest.NewServer(h)
		t.Cleanup(servers[i].Close)
	}

	prices := filepath.Join(t.TempDir(), "prices.json")
	table := `{"models":{"llama3.2:3b":[{"max_output_tokens":512,"amount":"` + price + `"}]}}`
	if err := os.WriteFile(prices, []byte(table), 0o600); err != nil {
		t.Fatal(err)
	}
	cfg, err := config.Load(func(key string) string {
		return map[string]string{
			"PROVIDER_GATEWAY_UPSTREAM_URL":    servers[2].URL + "/v1",
			"PROVIDER_GATEWAY_UPSTREAM_KEY":    upstreamKey,
			"PROVIDER_GATEWAY_PAY_TO":          payTo,
			"PROVIDER_GATEWAY_PRICES_FILE":     prices,
			"PROVIDER_GATEWAY_RECEIPTS_DIR":    filepath.Dir(prices),
			"PROVIDER_GATEWAY_FACILITATOR_URL": servers[0].URL,
			"PROVIDER_GATEWAY_MIRROR_URL":      servers[1].URL,
			"PROVIDER_GATEWAY_PUBLIC_URL":      "https://gateway.example.org",
			"PROVIDER_GATEWAY_CONFIRM_TIMEOUT": "300ms",
		}[key]
	})
	if err != nil {
		t.Fatal(err)
	}
	return cfg
}

// payment builds a PAYMENT-SIGNATURE header for the gateway's price and
// returns it with the transaction Base64 inside it.
func payment(t *testing.T, amount, txID string) (header, transaction string) {
	t.Helper()
	id, err := hiero.TransactionIdFromString(txID)
	if err != nil {
		t.Fatal(err)
	}
	key, err := hiero.PrivateKeyGenerateEd25519()
	if err != nil {
		t.Fatal(err)
	}
	receiver, err := hiero.AccountIDFromString(payTo)
	if err != nil {
		t.Fatal(err)
	}
	tx, err := hiero.NewTransferTransaction().
		SetTransactionID(id).
		SetNodeAccountIDs([]hiero.AccountID{{Account: 3}}).
		SetTransactionValidDuration(120*time.Second).
		AddHbarTransfer(hiero.AccountID{Account: 11719024}, hiero.HbarFromTinybar(-1000000)).
		AddHbarTransfer(receiver, hiero.HbarFromTinybar(1000000)).
		Freeze()
	if err != nil {
		t.Fatal(err)
	}
	raw, err := tx.Sign(key).ToBytes()
	if err != nil {
		t.Fatal(err)
	}
	transaction = base64.StdEncoding.EncodeToString(raw)
	inner, _ := json.Marshal(map[string]string{"transaction": transaction})
	header, err = x402.EncodeHeader(x402.Payload{
		X402Version: x402.Version,
		Accepted: x402.Requirements{
			Scheme:            "exact",
			Network:           "hedera:testnet",
			Asset:             config.HBAR,
			Amount:            amount,
			PayTo:             payTo,
			MaxTimeoutSeconds: 180,
			Extra:             map[string]any{"feePayer": feePayer},
		},
		Payload: inner,
	})
	if err != nil {
		t.Fatal(err)
	}
	return header, transaction
}

// TestSecretsStayPrivate runs the real handler, facilitator client, Mirror
// Node client and upstream client against fake services and checks that
// neither the upstream key nor the payment shows up in a response or a log
// line, on success and on every kind of failure. It also checks who was
// charged and who got an answer.
func TestSecretsStayPrivate(t *testing.T) {
	txID := fmt.Sprintf("%s@%d.123456789", feePayer, time.Now().Unix())
	const (
		answerOK  = `{"id":"chatcmpl-1","object":"chat.completion","choices":[{"index":0,"message":{"role":"assistant","content":"the paid answer"},"finish_reason":"stop"}]}`
		verifyOK  = `{"isValid":true,"payer":"0.0.11719024"}`
		keyEchoed = `{"error":{"message":"Incorrect API key provided: ` + upstreamKey + `","code":"invalid_api_key"}}`
	)
	settleOK := `{"success":true,"payer":"0.0.11719024","transaction":"` + txID + `","network":"hedera:testnet"}`
	ok := func() *backends {
		return &backends{
			verifyStatus: 200, verifyBody: verifyOK,
			settleStatus: 200, settleBody: settleOK,
			mirrorResult: "SUCCESS", consensus: time.Now().Add(time.Second),
			chatStatus: 200, chatBody: answerOK,
		}
	}

	tests := []struct {
		name string
		// change turns the all-good backends into the case under test.
		change func(b *backends)
		// pay is the amount the payment is made out for; empty sends none.
		pay         string
		badHeader   bool
		wantStatus  int
		wantAnswer  bool
		wantChats   int
		wantSettles int
	}{
		{name: "no payment", change: func(*backends) {}, wantStatus: 402},
		{name: "paid", change: func(*backends) {}, pay: price, wantStatus: 200, wantAnswer: true, wantChats: 1, wantSettles: 1},
		{name: "payment header is not a payload", change: func(*backends) {}, pay: price, badHeader: true, wantStatus: 402},
		{name: "payment for another amount", change: func(*backends) {}, pay: "1", wantStatus: 402},
		{
			name: "verify rejects and quotes the request",
			change: func(b *backends) {
				b.verifyBody = `{"isValid":false,"invalidReason":"invalid_exact_hedera_payload_signature_invalid","invalidMessage":"bad: $REQUEST"}`
			},
			pay: price, wantStatus: 402,
		},
		{
			name:   "verify fails and quotes the request",
			change: func(b *backends) { b.verifyStatus, b.verifyBody = 500, `error while handling $REQUEST` },
			pay:    price, wantStatus: 502,
		},
		{
			name:   "upstream rejects the key and quotes it",
			change: func(b *backends) { b.chatStatus, b.chatBody = 401, keyEchoed },
			pay:    price, wantStatus: 502, wantChats: 1, wantSettles: 1,
		},
		{
			name:   "upstream fails and quotes the key",
			change: func(b *backends) { b.chatStatus, b.chatBody = 500, keyEchoed },
			pay:    price, wantStatus: 500, wantChats: 1, wantSettles: 1,
		},
		{
			name: "upstream answers and quotes the key",
			change: func(b *backends) {
				b.chatBody = `{"choices":[{"message":{"content":"my key is ` + upstreamKey + `"}}]}`
			},
			pay: price, wantStatus: 200, wantChats: 1, wantSettles: 1,
		},
		{
			name: "settle refuses and quotes the request",
			change: func(b *backends) {
				b.settleBody = `{"success":false,"errorReason":"insufficient_funds","errorMessage":"$REQUEST","transaction":"","network":"hedera:testnet"}`
			},
			pay: price, wantStatus: 402, wantSettles: 1,
		},
		{
			name:   "settle response fails but Mirror confirms payment",
			change: func(b *backends) { b.settleStatus, b.settleBody = 503, `$REQUEST` },
			pay:    price, wantStatus: 200, wantAnswer: true, wantChats: 1, wantSettles: 1,
		},
		{
			name:   "mirror node never shows the transaction",
			change: func(b *backends) { b.mirrorResult = "" },
			pay:    price, wantStatus: 202, wantSettles: 1,
		},
		{
			// What a restarted gateway sees when a payment it served before
			// is presented again and the facilitator calls it settled.
			name:   "mirror node shows a payment settled two minutes ago",
			change: func(b *backends) { b.consensus = time.Now().Add(-2 * time.Minute) },
			pay:    price, wantStatus: 402, wantSettles: 1,
		},
		{
			name:   "mirror node shows a failed transaction",
			change: func(b *backends) { b.mirrorResult = "INSUFFICIENT_PAYER_BALANCE" },
			pay:    price, wantStatus: 402, wantSettles: 1,
		},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			b := ok()
			tt.change(b)
			cfg := b.start(t, txID)

			var logs bytes.Buffer
			log := slog.New(slog.NewJSONHandler(&logs, &slog.HandlerOptions{Level: slog.LevelDebug}))
			h, err := newHandler(t.Context(), cfg, log)
			if err != nil {
				t.Fatal(err)
			}

			var seen strings.Builder
			do := func(req *http.Request) *httptest.ResponseRecorder {
				rec := httptest.NewRecorder()
				h.ServeHTTP(rec, req)
				rec.Header().Write(&seen)
				seen.WriteString(rec.Body.String())
				return rec
			}

			req := httptest.NewRequest(http.MethodPost, "/v1/chat/completions", strings.NewReader(chatBody))
			secrets := map[string]string{"upstream key": upstreamKey}
			if tt.pay != "" {
				header, transaction := payment(t, tt.pay, txID)
				if tt.badHeader {
					header = base64.StdEncoding.EncodeToString([]byte(`{"x402Version":2,"payload":{"transaction":"!!` + transaction + `"}}`))
				}
				req.Header.Set(x402.HeaderSignature, header)
				secrets["payment header"] = header
				secrets["transaction"] = transaction
			}
			rec := do(req)
			if rec.Code != tt.wantStatus {
				t.Errorf("status = %d, want %d; body %s", rec.Code, tt.wantStatus, rec.Body)
			}
			if got := strings.Contains(rec.Body.String(), "the paid answer"); got != tt.wantAnswer {
				t.Errorf("answer sent = %v, want %v", got, tt.wantAnswer)
			}
			if b.chats != tt.wantChats || b.settles != tt.wantSettles {
				t.Errorf("upstream calls = %d, settles = %d, want %d and %d", b.chats, b.settles, tt.wantChats, tt.wantSettles)
			}
			if rec.Code == http.StatusPaymentRequired && rec.Header().Get(x402.HeaderRequired) == "" {
				t.Error("402 without PAYMENT-REQUIRED")
			}

			models := do(httptest.NewRequest(http.MethodGet, "/v1/models", nil))
			if models.Code != http.StatusOK || !strings.Contains(models.Body.String(), `"llama3.2:3b"`) ||
				strings.Contains(models.Body.String(), "unpriced") {
				t.Errorf("GET /v1/models = %d %s", models.Code, models.Body)
			}

			if logs.Len() == 0 {
				t.Error("nothing was logged")
			}
			for name, secret := range secrets {
				// The decoded header too: a log line could hold its JSON.
				forms := []string{secret}
				if raw, err := base64.StdEncoding.DecodeString(secret); err == nil && name == "payment header" {
					forms = append(forms, string(raw))
				}
				for _, form := range forms {
					if strings.Contains(seen.String(), form) {
						t.Errorf("a response contains the %s", name)
					}
					if strings.Contains(logs.String(), form) {
						t.Errorf("the log contains the %s:\n%s", name, logs.String())
					}
				}
			}
		})
	}
}

// TestNewHandlerRefusesAPayeeThatPaysTheFee checks the start-up guard: such a
// payee's credit is the price less the fee, so no payment would ever confirm.
func TestNewHandlerRefusesAPayeeThatPaysTheFee(t *testing.T) {
	b := &backends{}
	cfg := b.start(t, feePayer+"@1.1")
	cfg.PayTo = feePayer
	_, err := newHandler(t.Context(), cfg, slog.New(slog.DiscardHandler))
	if err == nil || !strings.Contains(err.Error(), "fee payer") {
		t.Errorf("newHandler error = %v, want one about the fee payer", err)
	}
}

// TestNewHandlerNeedsAFeePayer checks that the gateway does not start when
// the facilitator does not serve the configured network.
func TestNewHandlerNeedsAFeePayer(t *testing.T) {
	b := &backends{}
	cfg := b.start(t, feePayer+"@1.1")
	cfg.Network = "hedera:mainnet"
	_, err := newHandler(t.Context(), cfg, slog.New(slog.DiscardHandler))
	if err == nil || !strings.Contains(err.Error(), "fee payer") {
		t.Errorf("newHandler error = %v, want one about the fee payer", err)
	}
}
