# @probono/tools

The lab agent's side of a purchase: quote a provider node, pay it once over x402 in USDC on Hedera testnet, get the answer and keep a record that proves what was sent and received.

Testnet only. The asset is USDC `0.0.429274` and the facilitator is Blocky402; both come from `@probono/shared` config. The x402 headers and payload shapes follow [`docs/decisions/0001-x402-payer.md`](../../docs/decisions/0001-x402-payer.md) and `@x402/core` 2.33.0.

## Setup

```sh
cd packages/shared && npm install && npm run build
cd ../tools && npm install
```

The payer account is read from the repo-root `.env`, using the names already in `.env.example`:

| Variable | Used by | Notes |
| --- | --- | --- |
| `AGENT_ACCOUNT_ID` | `probono call` | The paying account. It must be associated with USDC and hold some. |
| `AGENT_ACCOUNT_KEY` | `probono call` | DER hex (starts with `30` and is longer than 64 hex characters) is used as is. For raw hex, the key type is read from the Mirror Node and must be `ED25519` or `ECDSA_SECP256K1`. Never printed. |
| `PROBONO_RECORDS_DIR` | `probono call` | Where call records go. Default `packages/tools/.records/`, which is git-ignored. |
| `HEDERA_NETWORK` | both | If set, it must be `testnet`. |
| `PROVIDER_ACCOUNT_ID` | test provider, network tests | The payee of the test provider. |

## Command line

```sh
npm run probono -- quote --provider <url> --prompt "Name one prime number." --model <id> --template <id>
npm run probono -- call  --provider <url> --prompt "Name one prime number." --model <id> --template <id> --max-usdc 0.05
npm run probono -- call  --provider <url> --request request.json --max-usdc 0.05
```

`--request` takes a JSON file holding the canonical inference request (`model`, `template`, `messages`, `seed`, `temperature` = 0, `maxTokens`). With `--prompt`, the request is one user message, with `--seed` (default 0) and `--max-tokens` (default 256).

`call` needs `--max-usdc`, the most this call may pay. There is no default. It prints the answer, the amount, the transaction ID, the HashScan link and the record file. A failure prints `error <reason>: <detail>`, plus the transaction ID and HashScan link when money may have moved. Exit codes: 0 success, 1 refused or failed, 2 usage error.

To try it end to end without the Go provider, start the test provider in one terminal and call it from another:

```sh
npm run provider:test -- --port 8090
npm run probono -- call --provider http://127.0.0.1:8090/v1/inference --prompt "Name one prime number." --model stub-model --template chatml --max-usdc 0.01
```

Each call costs 0.01 USDC.

## Library

```ts
import { loadPayerAccount, paidCall, quoteProvider, singleKeyPaymentSigner } from '@probono/tools'

const quote = await quoteProvider(endpoint, request)
const payer = singleKeyPaymentSigner(await loadPayerAccount(process.env))
const result = await paidCall(endpoint, request, payer, { maxAmount: 50_000n })
result.answer, result.transactionId, result.hashscanUrl, result.reqHash, result.resHash
```

- `resolveProvider(target)` turns the caller's provider target into a URL. Today the target is an http(s) URL. Resolving an ENS name will go here, and nothing else needs to change.
- `quoteProvider(endpoint, request)` sends the unpaid request and parses the `PAYMENT-REQUIRED` header (x402 version 2). It takes the entry whose scheme is `exact`, whose network is `hedera:testnet` and whose asset is the configured USDC. It also refuses a malformed amount, `payTo` or time limit, a fee payer other than the configured facilitator's, and any `assetTransferMethod` other than `cryptoTransfer`.
- `PaymentSigner` has one method, `signPayment(quote)`, which returns `{ transactionBytes, transactionId }`. `singleKeyPaymentSigner` builds the USDC transfer with a transaction ID for the facilitator's fee payer, a 120 s validity, `freezeWith(Client.forTestnet())`, and one signature. The grant-account version can ask the policy service to build and sign, then countersign. `paidCall` never builds a transaction itself, so it needs no change for that.
- `paidCall(endpoint, request, payer, { maxAmount })` returns the answer text exactly as returned, the transaction ID in Mirror Node form, the HashScan link, the amount, `reqHash`, `resHash`, the token usage and the record path. If the record could not be saved, `recordPath` is undefined and `warning` is a `record_failed` error that carries the transaction ID; the answer is still returned. `maxAmount` is in the asset's smallest units (USDC: 6 decimals) and is required. Pass `signal` to cancel; a cancel after signing ends with `aborted` and the transaction ID.

## What `paidCall` checks before money moves

1. The request must be a valid canonical inference request.
2. The quote must pass the checks above, and its amount must not exceed `maxAmount`.
3. After the payer signs, the bytes are decoded and must match the quote: the transaction ID is the one the payer reported, the fee payer is the quote's, no HBAR moves, and there is exactly one USDC debit and one USDC credit of the quoted amount to `payTo`. At least 30 s of the validity window must remain.

A failure at any step stops the call with nothing sent. This decoding reads the first node copy only, as the SDK does. The byte-for-byte check of every node copy, for bytes built by someone else, belongs to the countersigning step of the grant-account payer.

## Never pay twice

One call builds at most one payment. The transaction ID is fixed when the payment is signed, before the first paid request. Every retry sends the same `PAYMENT-SIGNATURE`, unchanged. Hedera refuses a duplicate transaction ID, and a provider serves a retry that carries an already settled transaction ID without charging again.

- A dropped connection, a timeout, a 5xx, a 408, 425 or 429, or a 200 whose body is not a chat completion is retried with the same payment. The default is 4 attempts, with waits of 2 s, 4 s, 6 s.
- Any other 3xx or 4xx (including a 402) to a paid request is not retried. The client asks the Mirror Node once: `SUCCESS` ends with `paid_but_no_answer`; anything else ends at once with `payment_failed`, the transaction ID and the provider's reason.
- When the retries run out, the client polls the Mirror Node every 3 s until the payment's validity window has passed, plus 15 s of grace for Mirror Node lag. Temporary Mirror Node errors do not stop the polling:
  - `SUCCESS` with the expected credit: the money moved. The call ends with `paid_but_no_answer` and the transaction ID.
  - Found with another result: `payment_failed` and the transaction ID.
  - Still not found when the window and grace have passed: `payment_expired` and the transaction ID. No new payment is built; the caller decides whether to start a new call.
- If the final state cannot be determined (the last Mirror Node lookup failed, or the single check after a refusal failed), the call ends with `mirror_error` and the transaction ID, and writes a record with outcome `unknown` that keeps the provider's reason and the Mirror Node error.
- Every error raised after the payer has signed carries the transaction ID. An error that is not a `ToolsError` becomes `aborted` if the caller cancelled, otherwise `unexpected_error`.
- A Mirror Node lookup must return the requested transaction ID (the parent, nonce 0, not scheduled). On `SUCCESS` it must show a credit of exactly the quoted amount (an integer) and token to `payTo`. A 404 counts as "not found" only when its body is the Mirror Node's own `{"_status":{"messages":[{"message":"Not found"}]}}`. Any other answer, another 404, a non-2xx, a body that is not JSON, or a timeout is `mirror_error`.
- Every request is sent with `redirect: 'manual'`, so redirects are never followed and the payment header never leaves the provider's origin. A 3xx status from a provider is `provider_error`, from the Mirror Node `mirror_error`.

Timeouts: 60 s per provider request, 10 s per Mirror Node request.

## Records

Every call that returns an answer, ends in `paid_but_no_answer`, or ends with an unknown final state writes `<transactionId>.json` to the records directory. The file holds the transaction ID, `outcome` (`answered`, `paid_but_no_answer` or `unknown`), provider endpoint, request, answer text, `reqHash`, `resHash`, amount (smallest units, string), asset, `payTo`, `providerReason`, `mirrorError` and `paidAt` (ISO 8601). Without an answer, `answer` and `resHash` are `null`; `providerReason` and `mirrorError` are `null` when they do not apply. It is written to a temporary file first, then renamed. A failure to save never loses the answer: the call still returns it, with a `record_failed` warning, and the CLI prints that warning with the transaction ID. Calls that end in any other error write no record; their transaction ID is in the error.

## Reason codes

Every refusal or failure is a `ToolsError` whose `reason` is one of:

| Code | Meaning |
| --- | --- |
| `request_invalid` | The request is not a canonical inference request, or an option such as `maxAmount` is missing or malformed |
| `endpoint_invalid` | The provider target is not an http(s) URL, or it carries credentials |
| `provider_unreachable` | The provider could not be reached or timed out |
| `provider_error` | The provider answered with something other than the contract: no 402 when unpaid, a redirect, an error status or a malformed answer |
| `quote_invalid` | The 402 is malformed, or its amount, `payTo`, time limit, fee payer or transfer method is unacceptable; also a non-testnet `HEDERA_NETWORK` |
| `network_not_allowed` | The only exact entries are on a network other than Hedera testnet |
| `asset_not_allowed` | The only exact testnet entries are in an asset other than the configured USDC |
| `over_max_amount` | The quote is above `maxAmount` |
| `payment_invalid` | The signed payment does not match the quote, or too little of its validity window remains |
| `payment_failed` | The payment reached consensus with a result other than `SUCCESS`, or the provider refused it and the Mirror Node does not show it |
| `payment_expired` | The payment's validity window passed and the Mirror Node does not show it |
| `paid_but_no_answer` | The payment settled, but no answer came within the retry limit |
| `mirror_error` | A Mirror Node lookup failed or returned something unexpected; after signing, the payment's final state is unknown |
| `payer_invalid` | The payer account or key is missing or invalid |
| `record_failed` | A warning, not a failure: the answer arrived but its record could not be saved |
| `aborted` | The caller cancelled after the payment was signed; carries the transaction ID |
| `unexpected_error` | Something other than the cases above failed after the payment was signed; carries the transaction ID |

## Tests

| Command | What it does |
| --- | --- |
| `npm run check` | Type-check, Biome lint, unit tests. Offline. |
| `npm run test:coverage` | Unit tests with coverage |
| `npm run test:network` | Starts the test provider and makes three real 0.01 USDC payments: a `probono call`; a call whose first answer is lost after settlement (same transaction ID on the retry, one debit); and a call whose provider fails after settlement (`paid_but_no_answer`, one payment). Needs `AGENT_ACCOUNT_ID`, `AGENT_ACCOUNT_KEY` and `PROVIDER_ACCOUNT_ID`. |

The test provider (`test/support/test-provider.ts`) follows the provider contract. It answers an unpaid request with a 402, settles through Blocky402, waits until the Mirror Node shows the payment as `SUCCESS`, and only then returns an OpenAI-style chat completion. It serves a retry that carries an already settled transaction ID without settling again. It can drop the connection or return 500 after settlement, to simulate failures.
