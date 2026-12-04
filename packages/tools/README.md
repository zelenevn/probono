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
| `AGENT_ACCOUNT_KEY` | `probono call` | DER hex (starts with `30`) is used as is. For raw hex, the key type is read from the Mirror Node and must be `ED25519` or `ECDSA_SECP256K1`. Never printed. |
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
- `paidCall(endpoint, request, payer, { maxAmount })` returns the answer text exactly as returned, the transaction ID in Mirror Node form, the HashScan link, the amount, `reqHash`, `resHash`, the token usage and the record path. `maxAmount` is in the asset's smallest units (USDC: 6 decimals) and is required.

## What `paidCall` checks before money moves

1. The request must be a valid canonical inference request.
2. The quote must pass the checks above, and its amount must not exceed `maxAmount`.
3. After the payer signs, the bytes are decoded and must match the quote: the transaction ID is the one the payer reported, the fee payer is the quote's, no HBAR moves, and there is exactly one USDC debit and one USDC credit of the quoted amount to `payTo`. At least 30 s of the validity window must remain.

A failure at any step stops the call with nothing sent. This decoding reads the first node copy only, as the SDK does. The byte-for-byte check of every node copy, for bytes built by someone else, belongs to the countersigning step of the grant-account payer.

## Never pay twice

The transaction ID is fixed when the payment is signed, before the first paid request. Every retry sends the same `PAYMENT-SIGNATURE`, unchanged. Hedera refuses a duplicate transaction ID, and a provider serves a retry that carries an already settled transaction ID without charging again.

- A dropped connection, a timeout, a 5xx, or a 200 whose body is not a chat completion is retried with the same payment. The default is 4 attempts, with waits of 2 s, 4 s, 6 s.
- A 4xx (including a 402) to a paid request is not retried.
- When the attempts run out, the Mirror Node decides what happened:
  - `SUCCESS` with the expected credit: the money moved. The call ends with `paid_but_no_answer` and the transaction ID. No second payment is built.
  - Found with another result: `payment_failed` and the transaction ID.
  - Not found: the client polls every 3 s until the validity window has passed, plus 20 s for Mirror Node lag. If the payment shows up, the rules above apply. If it never shows up, it is dead. The client then quotes again (checked against `maxAmount` again) and builds one new payment. After `maxPayments` (default 2) dead payments the call ends with `payment_expired` and the last transaction ID.
- A Mirror Node lookup must return the requested transaction ID (the parent, nonce 0, not scheduled). On `SUCCESS` it must show the credit of the quoted amount and token to `payTo`. Any other answer, a non-2xx other than 404, a body that is not JSON, or a timeout is `mirror_error`. It is never read as "not found".

Timeouts: 60 s per provider request, 10 s per Mirror Node request.

## Records

Every call that returns an answer writes `<transactionId>.json` to the records directory. The file holds the transaction ID, provider endpoint, request, answer text, `reqHash`, `resHash`, amount (smallest units, string), asset, `payTo` and `paidAt` (ISO 8601). It is written to a temporary file first, then renamed. A call that ends without an answer writes no record; its transaction ID is in the error.

## Reason codes

Every refusal or failure is a `ToolsError` whose `reason` is one of:

| Code | Meaning |
| --- | --- |
| `request_invalid` | The request is not a canonical inference request, or an option such as `maxAmount` is missing or malformed |
| `endpoint_invalid` | The provider target is not an http(s) URL, or it carries credentials |
| `provider_unreachable` | The provider could not be reached or timed out |
| `provider_error` | The provider answered with something other than the contract: no 402 when unpaid, an error status or a malformed answer |
| `quote_invalid` | The 402 is malformed, or its amount, `payTo`, time limit, fee payer or transfer method is unacceptable; also a non-testnet `HEDERA_NETWORK` |
| `network_not_allowed` | The only exact entries are on a network other than Hedera testnet |
| `asset_not_allowed` | The only exact testnet entries are in an asset other than the configured USDC |
| `over_max_amount` | The quote is above `maxAmount` |
| `payment_invalid` | The signed payment does not match the quote, or too little of its validity window remains |
| `payment_failed` | The payment reached consensus with a result other than `SUCCESS` |
| `payment_expired` | Every payment expired without reaching the ledger |
| `paid_but_no_answer` | The payment settled, but no answer came within the retry limit |
| `mirror_error` | A Mirror Node lookup failed or returned something unexpected |
| `payer_invalid` | The payer account or key is missing or invalid |

## Tests

| Command | What it does |
| --- | --- |
| `npm run check` | Type-check, Biome lint, unit tests. Offline. |
| `npm run test:coverage` | Unit tests with coverage |
| `npm run test:network` | Starts the test provider and makes three real 0.01 USDC payments: a `probono call`; a call whose first answer is lost after settlement (same transaction ID on the retry, one debit); and a call whose provider fails after settlement (`paid_but_no_answer`, one payment). Needs `AGENT_ACCOUNT_ID`, `AGENT_ACCOUNT_KEY` and `PROVIDER_ACCOUNT_ID`. |

The test provider (`test/support/test-provider.ts`) follows the provider contract. It answers an unpaid request with a 402, settles through Blocky402, waits until the Mirror Node shows the payment as `SUCCESS`, and only then returns an OpenAI-style chat completion. It serves a retry that carries an already settled transaction ID without settling again. It can drop the connection or return 500 after settlement, to simulate failures.
