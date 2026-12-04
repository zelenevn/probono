# Provider gateway: build plan for Orca workers on netcup

Task T06c. Everything lands in PR #1, branch `t06b-vendor-gateway`. Delete this file when the build is done.

Read first: [`README.md`](./README.md), [`0001-x402-payer.md`](../../docs/decisions/0001-x402-payer.md), [`0003-provider-gateway-and-upstreams.md`](../../docs/decisions/0003-provider-gateway-and-upstreams.md).

## What is being built

A Go service a provider runs in front of its own model. One upstream, any OpenAI-compatible server.

1. `POST /v1/chat/completions` without payment: 402 with the price.
2. With payment: facilitator `/verify`, forward to the upstream, facilitator `/settle`, wait for the Mirror Node, return the upstream's answer.
3. `GET /v1/models`: the upstream's models that have a price. Free.
4. `GET /healthz`.

Not in this plan: `usage.receipt` on HCS (T07), `GET /manifest`, settling before the model runs.

## Decisions already made

- **Full OpenAI pass-through.** The gateway does not validate the request's structure and forwards the body as is. It reads only `model`, the output limit, `stream` and `n`.
- **One upstream**, from `PROVIDER_GATEWAY_UPSTREAM_URL`. Models come from the upstream's `GET /models`, fetched on the first request that needs them and again when the copy is older than `PROVIDER_GATEWAY_MODELS_REFRESH`; there is no background loop.
- **Prices in a JSON file**, by output-size tier. Mark the loader `TODO`: prices will later come from the manifest or a provider tool.
- **Asset: HBAR** (`0.0.0`), amounts in tinybars. A config value switches it to a token ID.
- **Accounts and URLs from the environment**; ship `.env.example`.
- **Wire format: x402 v2**, as measured in the T02 spike. Facilitator: Blocky402.
- **Settle after the upstream answers**, so a failed call is not charged. A Hedera transaction lives at most 180 s and the client's default is 120 s, so the upstream timeout defaults to 75 s.
- **Answer only after the Mirror Node shows `SUCCESS`** with the expected transaction ID, payee and amount.

Working assumptions (the owner can overrule them):

1. A request with no output limit is priced at the top tier, and the gateway adds that tier's limit to the forwarded body.
2. Streaming is buffered: the gateway reads the whole upstream stream, settles, then sends the events.
3. Only `chat/completions` and `models` exist; other OpenAI paths answer 404.
4. A model with no price is not sold and not listed.
5. `n` greater than 1 is refused with 400.

## Rules for every worker

- Go 1.26, standard library only. No new dependencies.
- On netcup Go is at `/usr/local/go/bin`; it is not in `PATH`. Use `export PATH=$PATH:/usr/local/go/bin GOPROXY=https://proxy.golang.org,direct`.
- Edit only the files your task names. If a contract below does not fit, do not change it: ask the coordinator.
- Tests use `net/http/httptest`. No call to a real facilitator, Mirror Node, vendor or model.
- Never read, print or commit `.env` files. Never log payment bytes or an upstream key.
- Match the style of `backend/simple-adapter`: `log/slog` JSON logs, `http.ServeMux` method patterns, table tests, comments in English.
- Before reporting: `gofmt -l .` is empty, `go vet` and `go test -race -count=1` pass for your package.
- Commit on your own branch with a message that says what and why. Do not push: netcup has no write access to GitHub. The coordinator fetches branches over SSH.
- Report: what you built, test output, any place you departed from the contract, anything you could not verify.

## Layout and contracts

Wave 0 creates these files with the exported API below and bodies that return `errors.New("not implemented")`. Workers fill in the bodies.

```
backend/provider-gateway/
  main.go                 coordinator
  internal/config/        coordinator
  internal/x402/          worker x402
  internal/mirror/        worker mirror
  internal/upstream/      worker upstream
  internal/pricing/       worker pricing
  internal/server/        worker server
```

### `internal/x402`

```go
const (
	HeaderRequired  = "PAYMENT-REQUIRED"  // server to client, 402
	HeaderSignature = "PAYMENT-SIGNATURE" // client to server, retry
	HeaderResponse  = "PAYMENT-RESPONSE"  // server to client, 200
	Version         = 2
)

type Requirements struct {
	Scheme            string         `json:"scheme"`  // "exact"
	Network           string         `json:"network"` // "hedera:testnet"
	Asset             string         `json:"asset"`
	Amount            string         `json:"amount"`
	PayTo             string         `json:"payTo"`
	MaxTimeoutSeconds int            `json:"maxTimeoutSeconds"`
	Extra             map[string]any `json:"extra"` // {"feePayer": "0.0.x"}
}

type Resource struct {
	URL         string `json:"url"`
	Description string `json:"description,omitempty"`
	MimeType    string `json:"mimeType,omitempty"`
}

type Required struct {
	X402Version int            `json:"x402Version"`
	Error       string         `json:"error,omitempty"`
	Resource    Resource       `json:"resource"`
	Accepts     []Requirements `json:"accepts"`
}

type Payload struct {
	X402Version int             `json:"x402Version"`
	Resource    *Resource       `json:"resource,omitempty"`
	Accepted    Requirements    `json:"accepted"`
	Payload     json.RawMessage `json:"payload"` // {"transaction": "<base64>"}
}

type VerifyResult struct {
	IsValid        bool   `json:"isValid"`
	InvalidReason  string `json:"invalidReason,omitempty"`
	InvalidMessage string `json:"invalidMessage,omitempty"`
	Payer          string `json:"payer,omitempty"`
}

type SettleResult struct {
	Success      bool   `json:"success"`
	ErrorReason  string `json:"errorReason,omitempty"`
	ErrorMessage string `json:"errorMessage,omitempty"`
	Payer        string `json:"payer,omitempty"`
	Transaction  string `json:"transaction"` // "0.0.x@seconds.nanos"
	Network      string `json:"network"`
}

func EncodeHeader(v any) (string, error)           // Base64 of JSON
func DecodePayload(header string) (Payload, error) // rejects versions other than 2
func (r Requirements) Matches(accepted Requirements) bool
func (p Payload) Fingerprint() string // SHA-256 hex of the transaction bytes, for the replay guard

type Facilitator struct{ /* ... */ }
func NewFacilitator(baseURL string, hc *http.Client) *Facilitator
func (f *Facilitator) FeePayer(ctx context.Context, network string) (string, error) // GET /supported
func (f *Facilitator) Verify(ctx context.Context, p Payload, r Requirements) (VerifyResult, error)
func (f *Facilitator) Settle(ctx context.Context, p Payload, r Requirements) (SettleResult, error)
```

- `/verify` and `/settle` take `{"x402Version": 2, "paymentPayload": ..., "paymentRequirements": ...}`. Always send the gateway's own requirements, never the client's copy.
- `Matches` compares every field, `Extra` included, the way the reference server's deep equality does.
- A non-2xx answer or a body that is not JSON is an error, not a rejection. A facilitator can answer HTTP 200 with `isValid: false`.
- Source of truth: `docs/decisions/0001-x402-payer.md` ("HTTP headers", "Rejection bodies"), `spikes/x402/src/facilitator.ts`, and the types in `@x402/core` 2.33.0.

### `internal/mirror`

```go
type Expect struct {
	TransactionID string // "0.0.x@seconds.nanos", from SettleResult.Transaction
	PayTo         string
	Asset         string // "0.0.0" is HBAR, otherwise a token ID
	Amount        string // smallest units
	NotBefore     time.Time // earliest consensus time accepted; zero means any
}

type Client struct{ /* ... */ }
func New(baseURL string, hc *http.Client) *Client
func (c *Client) Confirm(ctx context.Context, want Expect) error
```

- Poll `GET {base}/api/v1/transactions/{id}` every 500 ms until `ctx` ends. The ID in the path is `0.0.x-seconds-nanos`, nanos padded to nine digits.
- Refuse an empty or malformed transaction ID before any request: an empty ID turns the URL into the list of recent transactions.
- Succeed only if the returned `transaction_id` equals the expected one, `result` is `SUCCESS`, and the payee is credited exactly the amount: in `transfers` for HBAR, in `token_transfers` with the matching `token_id` otherwise.
- With `NotBefore` set, a transaction that reached consensus earlier is a mismatch: it is an old payment presented again. The server sets it to the start of its settle call less 30 s.
- A `DUPLICATE_TRANSACTION` record under the same ID is skipped. A staked payee's credit may exceed the amount by exactly the staking reward listed for it.
- A found transaction with another result is a final error. Not found yet, or an HTTP error, means keep polling. This is requirement 3 under "Known gaps" in decision 0001.

### `internal/upstream`

```go
type Model struct {
	ID      string `json:"id"`
	Object  string `json:"object"`
	Created int64  `json:"created,omitempty"`
	OwnedBy string `json:"owned_by,omitempty"`
}

type Result struct {
	Status      int
	ContentType string
	Body        []byte // whole body; for a stream, every SSE event as received
}

type Client struct{ /* ... */ }
func New(baseURL, apiKey string, hc *http.Client) *Client
func (c *Client) Models(ctx context.Context) ([]Model, error) // GET {base}/models
func (c *Client) ChatCompletions(ctx context.Context, body []byte) (Result, error) // POST {base}/chat/completions
```

- `baseURL` already ends in `/v1` or the provider's equivalent. Send `Authorization: Bearer <apiKey>` only when the key is not empty.
- Forward the body unchanged. Read the whole response, stream or not, up to a size cap, and return it. A non-2xx status is a `Result`, not an error; a transport failure or timeout is an error that wraps `context.DeadlineExceeded` where it applies.
- The key must not appear in any error text or log line.

### `internal/pricing`

```go
type Request struct {
	Model    string
	Limit    int64 // output limit; 0 when the request sets none
	HasLimit bool
	Stream   bool
	N        int64 // 1 when absent
	HasMaxTokens bool // the limit came as max_tokens
}

type Quote struct {
	Amount string // smallest units of the asset
	Limit  int64  // the tier's output limit
	Body   []byte // the body to forward; differs from the input only if a limit was added
}

type Table struct{ /* ... */ }
func Load(path string) (Table, error) // TODO: prices will come from the manifest
func Inspect(body []byte) (Request, error)
func (t Table) Sells(model string) bool
func (t Table) Quote(req Request, body []byte) (Quote, error)

var (
	ErrUnknownModel = errors.New("model is not sold")
	ErrTooLarge     = errors.New("output limit is above the top tier")
	ErrMultiple     = errors.New("n above 1 is not supported")
)
```

- File format, with tiers in ascending order and `"*"` as an optional default:

```json
{
  "models": {
    "llama3.2:3b": [
      {"max_output_tokens": 512, "amount": "1000000"},
      {"max_output_tokens": 4096, "amount": "5000000"}
    ]
  }
}
```

- The limit is `max_completion_tokens` or `max_tokens`; when both are present, the larger of the two, so an upstream that honours only one of them cannot produce more than was paid for. The tier is the smallest whose `max_output_tokens` covers the limit.
- `Inspect` refuses a body on which two JSON parsers could read a different model, limit or `n`: one of the five keys twice, a key that differs from one of them only in case, a `null` or non-integer limit, and the keys `n_predict`, `max_new_tokens` and `best_of`, which some upstreams read as a limit or a multiplier.
- With no limit: use the top tier and add `max_tokens` with that tier's limit to the body. With a limit given only as `max_completion_tokens`: add `max_tokens` with the same value, because an upstream that does not know `max_completion_tokens` would otherwise generate without a limit. Change nothing else in the body; unknown fields must survive.
- `Load` rejects an empty table, tiers out of order, and amounts that are not positive integers or do not fit in int64.

### `internal/server`

```go
type Facilitator interface {
	Verify(ctx context.Context, p x402.Payload, r x402.Requirements) (x402.VerifyResult, error)
	Settle(ctx context.Context, p x402.Payload, r x402.Requirements) (x402.SettleResult, error)
}
type Confirmer interface {
	Confirm(ctx context.Context, want mirror.Expect) error
}
type Upstream interface {
	Models(ctx context.Context) ([]upstream.Model, error)
	ChatCompletions(ctx context.Context, body []byte) (upstream.Result, error)
}

type Config struct {
	Network, Asset, PayTo, FeePayer string
	PublicURL                       string // for Resource.URL
	MaxTimeoutSeconds               int    // for Requirements.MaxTimeoutSeconds
	MaxBodyBytes                    int64
	UpstreamTimeout, ConfirmTimeout time.Duration
	ModelsRefresh                   time.Duration
	MaxInFlight                     int // paid requests in progress at once; zero means no cap
}

func New(cfg Config, prices pricing.Table, f Facilitator, m Confirmer, u Upstream, log *slog.Logger) *Server
func (s *Server) Handler() http.Handler
```

Paid request, in order. Each failure stops the flow.

| Step | On failure |
| --- | --- |
| Read the body, capped | 413 |
| `pricing.Inspect`, model is sold and listed by the upstream, `Quote` | 400, or 404 for an unknown model |
| No `PAYMENT-SIGNATURE` | 402 with `PAYMENT-REQUIRED` and `Cache-Control: no-store` |
| `DecodePayload`, `Matches` | 402 with a fresh `PAYMENT-REQUIRED` and an `error` |
| A free slot, when `MaxInFlight` is set | 503 with `Retry-After`; the payment is not touched |
| Replay guard on `Fingerprint` | 409; the entry is released if settle is never attempted, otherwise kept for 5 minutes |
| `Verify` | 402 if invalid, 502 if the facilitator failed |
| `ChatCompletions` under `UpstreamTimeout` | 502 or 504; **no settle**; release the replay entry |
| Upstream status is not 2xx | pass a 4xx or 5xx through, except 401 and 403, which are about the gateway's own key and get a fixed 502; anything else is a fixed 502; **no settle**; release the replay entry |
| `Settle`, detached from the client's cancellation | 402 if refused, 502 if the facilitator failed |
| The settled transaction ID parses, its valid start is within 5 minutes back and 1 minute ahead, and it was not settled here in the last 10 minutes | 502, or 409 for a repeat; the answer is not sent |
| `Confirm` under `ConfirmTimeout` | 502, and the answer is not sent |
| Send the upstream body and content type, `PAYMENT-RESPONSE`, `Cache-Control: private` | |

- The 402 body is JSON with the same `Required` object, so `curl` shows the price.
- Errors use the OpenAI shape: `{"error": {"message": "...", "type": "...", "code": "..."}}` with fixed messages. A facilitator's or upstream's own error text goes to the log only.
- Log one line per request: model, amount, payer, transaction ID, upstream status, durations. Never the body, the payment header or a key.
- `GET /v1/models` answers `{"object": "list", "data": [...]}` from a cached copy of the upstream list, filtered by `Sells`.
- Tests use fakes of the three interfaces. Cover every row of the table, that settle is never called when the upstream fails, and that a second request with the same payment gets 409.

## Waves

The coordinator is the Claude session on the owner's Mac. Workers are Orca workers on netcup, started with `orchestration worker-start --on netcup --worktree new-child --repo id:02d0dd05-a7c6-4eab-8f41-3b14ab7fccb5 --agent claude --model <model>`. At most four run at once.

| Wave | Who | Model | Branch | Work |
| --- | --- | --- | --- | --- |
| 0 | coordinator | Fable | `t06b-vendor-gateway` | Module, `internal/config`, `.env.example`, stubs with the contracts above, `/healthz`, CI workflow. Push. |
| 1a | worker x402 | Fable | `pg/x402` | `internal/x402` |
| 1a | worker server | Fable | `pg/server` | `internal/server` |
| 1a | worker upstream | Opus | `pg/upstream` | `internal/upstream` |
| 1a | worker pricing | Opus | `pg/pricing` | `internal/pricing`, `prices.example.json` |
| 1b | worker mirror | Opus | `pg/mirror` | `internal/mirror` |
| 1b | worker adapter | Opus | `pg/adapter-models` | `GET /v1/models` in `backend/simple-adapter`, with the spec and tests |
| 2 | coordinator | Fable | `t06b-vendor-gateway` | Fetch the branches over SSH, merge, wire `main.go`, run all checks, fix the seams, add the "no key or payment in responses or logs" test on the real packages. Push. |
| 3 | worker packaging | Opus | `pg/packaging` | Dockerfile, Makefile, README, both `.env.example`, decision 0003 |
| 3 | worker e2e | Opus | `pg/e2e` | A TypeScript script in `spikes/x402` that pays the gateway in testnet HBAR, built on the spike's client |
| 3 | worker reviewer | Opus | none | Report only: ways to get an answer without paying, replay, changed requirements, leaks |
| 4 | coordinator and owner | Fable | `t06b-vendor-gateway` | Fix what the reviewer found. One real testnet payment from the Mac, which has the `.env`. Update the T06c card and the PR. |

Every worker branch starts from the wave 0 commit: `git fetch origin t06b-vendor-gateway` and branch from `FETCH_HEAD`.

## State of netcup, checked 2026-12-04

- Orca server `netcup` is paired. The project is cloned at `/home/ai/probono`, on `main`.
- Reading from GitHub works. Writing does not: user `ai` has no credentials and `gh` is not installed.
- Go 1.26.5 at `/usr/local/go/bin`, outside `PATH`. Claude Code is installed; Codex is not.
- 4 cores, 7 GB of memory with about 3 GB free.
- Not checked: whether Claude is signed in for `ai`, and which models that account can use.

## Open before the start

1. How worker commits come back. The plan assumes the coordinator fetches them over SSH. The alternative is a write credential on netcup.
2. Whether the owner wants to see the wave 0 contracts before wave 1 starts. The plan assumes yes.
