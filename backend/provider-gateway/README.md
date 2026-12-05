# Provider gateway

What a provider runs in front of its own model to sell chat completions on the market, one paid HTTP request at a time. Payment is x402 v2 on Hedera, through a facilitator (Blocky402 by default).

- OpenAI-compatible: `POST /v1/chat/completions` and `GET /v1/models`.
- One upstream per gateway: any OpenAI-compatible server on the provider's side, such as Ollama, vLLM, a third-party API or the [simple adapter](../simple-adapter).
- Fixed price per request by output-size tier, from a JSON price file. HBAR by default, or a token.
- The upstream runs before the payment is settled, so a failed call is not charged. The answer is sent only after the Mirror Node shows the payment as `SUCCESS`.
- The gateway holds no Hedera key. It names the payee account; the facilitator's fee payer pays the network fee.

Decisions: [x402 payer and wire format](../../docs/decisions/0001-x402-payer.md), [provider gateway and upstreams](../../docs/decisions/0003-provider-gateway-and-upstreams.md).

## Request flow

1. The caller sends an ordinary chat completion request. The gateway prices it and answers 402 with the price.
2. The caller signs a Hedera transfer for that price and sends the same request again with the payment in `PAYMENT-SIGNATURE`.
3. The gateway checks the payment against its own requirements, has the facilitator verify it, calls the upstream, has the facilitator settle it, waits for the Mirror Node, then sends the upstream's answer with `PAYMENT-RESPONSE`.

Unpaid request:

```sh
curl -i http://127.0.0.1:8083/v1/chat/completions \
  -H 'Content-Type: application/json' \
  -d '{"model": "llama3.2:3b", "max_tokens": 256, "messages": [{"role": "user", "content": "Hello"}]}'
```

```
HTTP/1.1 402 Payment Required
Cache-Control: no-store
Content-Type: application/json
Payment-Required: eyJ4NDAyVmVyc2lvbiI6Mi...
```

```json
{
  "x402Version": 2,
  "error": "payment_required",
  "resource": {
    "url": "http://127.0.0.1:8083/v1/chat/completions",
    "description": "OpenAI-compatible chat completion",
    "mimeType": "application/json"
  },
  "accepts": [{
    "scheme": "exact",
    "network": "hedera:testnet",
    "asset": "0.0.0",
    "amount": "1000000",
    "payTo": "0.0.xxxxx",
    "maxTimeoutSeconds": 180,
    "extra": {"feePayer": "0.0.7162784"}
  }]
}
```

- The body is the same object as the Base64 JSON in `PAYMENT-REQUIRED`, so `curl` shows the price. The gateway writes it on one line.
- `amount` is in the asset's smallest unit: tinybars for HBAR (1,000,000 is 0.01 HBAR). Here the 512-token tier of [`prices.example.json`](./prices.example.json) covers `max_tokens: 256`.
- `resource.url` is `PROVIDER_GATEWAY_PUBLIC_URL` plus the path.
- `feePayer` is the facilitator's account that pays the network fee, read from its `GET /supported` at start unless `PROVIDER_GATEWAY_FEE_PAYER` is set.
- `error` says why the 402 was sent: `payment_required` (no payment), `invalid_payment` (the header is not a v2 payment with a transaction, or appears twice), `payment_requirements_mismatch` (the payment's `accepted` differs from the gateway's requirements in any field, `extra` included), `payment_verification_failed` (the facilitator rejected it), `payment_settlement_failed` (the facilitator refused to settle). A rejected 402 carries a fresh `PAYMENT-REQUIRED`.

A paid request is the same request with `PAYMENT-SIGNATURE: <Base64 JSON PaymentPayload>`, as the x402 v2 client in `@x402/core` and `@x402/hedera` builds it ([`spikes/x402`](../../spikes/x402/README.md) uses it). The client must echo the requirements exactly: the gateway sends its own copy to the facilitator, never the client's.

The answer is the upstream's status, `Content-Type` and body, with `PAYMENT-RESPONSE` (Base64 JSON: `success`, `payer`, `transaction`, `network`) and `Cache-Control: private`. No other upstream header is passed on.

## Endpoints

| Method and path | Paid | Answer |
| --- | --- | --- |
| `POST /v1/chat/completions` | yes | The upstream's answer, after payment |
| `GET /v1/models` | no | `{"object": "list", "data": [...]}`: the upstream's models that have a price |
| `GET /healthz` | no | `ok`; with receipts on and their database not available, 200 with `degraded: ...` (see "Receipts") |
| `GET /openapi.json` | no | The OpenAPI 3.1 description, from [`internal/server/openapi.json`](./internal/server/openapi.json) |
| `GET /docs` | no | Swagger UI for it |

- Any other path is 404 `not_found`. A wrong method on these paths is 405 `method_not_allowed` with `Allow`.
- The request body is passed to the upstream as sent. The gateway reads only `model`, `max_tokens`, `max_completion_tokens`, `stream` and `n`, and adds `max_tokens` when the request has no output limit.
- Streaming is buffered: with `"stream": true` the gateway reads the whole upstream stream, settles, waits for the Mirror Node, then sends every event at once.
- Swagger UI cannot sign a payment: "Try it out" on the chat endpoint shows the 402 and the price, unless a `PAYMENT-SIGNATURE` built by an x402 client is pasted in. Swagger UI 5.35.0 loads from jsDelivr with integrity hashes, so the browser needs internet access. Tests check that the spec's paths, error codes, 402 reasons and schema fields match the code; update `openapi.json` along with them.
- The model list is the upstream's `GET {upstream}/models`, cached. It is fetched on the first request that needs it and again when the copy is older than `PROVIDER_GATEWAY_MODELS_REFRESH`; there is no background refresh. If a refresh fails, the stale copy is used and the refresh is retried after 5 s at the earliest. With no copy at all, both endpoints answer 502 `upstream_unavailable`.

## Config

| Variable | Default | Meaning |
| --- | --- | --- |
| `PROVIDER_GATEWAY_UPSTREAM_URL` | required | The upstream's base URL, ending in `/v1` or its equivalent. http or https, no credentials, query or fragment. |
| `PROVIDER_GATEWAY_UPSTREAM_KEY` | empty | Sent to the upstream as `Authorization: Bearer`, only when set |
| `PROVIDER_GATEWAY_PAY_TO` | required | Hedera account that is paid, like `0.0.1234`. Not `0.0.0`. |
| `PROVIDER_GATEWAY_ADDR` | `127.0.0.1:8083` | Listen address. The Docker image sets `0.0.0.0:8083`. |
| `PROVIDER_GATEWAY_PUBLIC_URL` | `http://` + the listen address | The address callers use, sent in the 402 as the resource URL. Same rules as the upstream URL. |
| `PROVIDER_GATEWAY_PRICES_FILE` | `prices.json` | Price file, relative to the working directory. The Docker image sets `/etc/provider-gateway/prices.json`. |
| `PROVIDER_GATEWAY_NETWORK` | `hedera:testnet` | x402 network; must start with `hedera:` |
| `PROVIDER_GATEWAY_ASSET` | `0.0.0` | `0.0.0` is HBAR, amounts in tinybars. A token ID, like USDC `0.0.429274` on testnet, switches to that token, amounts in its smallest unit. |
| `PROVIDER_GATEWAY_FACILITATOR_URL` | `https://api.testnet.blocky402.com` | x402 facilitator: `GET /supported`, `POST /verify`, `POST /settle` |
| `PROVIDER_GATEWAY_FEE_PAYER` | empty | The facilitator's fee payer. When empty, read from `GET /supported` at start; the gateway does not start if that fails. |
| `PROVIDER_GATEWAY_MIRROR_URL` | `https://testnet.mirrornode.hedera.com` | Hedera Mirror Node |
| `PROVIDER_GATEWAY_MAX_TIMEOUT_SECONDS` | `180` | `maxTimeoutSeconds` in the 402, 1 to 180 |
| `PROVIDER_GATEWAY_MAX_BODY_BYTES` | `1048576` | Request body cap, 1024 to 16777216 |
| `PROVIDER_GATEWAY_MAX_IN_FLIGHT` | `16` | Paid requests in progress at once, 1 to 10000. More get 503 `overloaded`, not charged. |
| `PROVIDER_GATEWAY_UPSTREAM_TIMEOUT` | `75s` | Deadline for one upstream call, at most `180s` |
| `PROVIDER_GATEWAY_CONFIRM_TIMEOUT` | `30s` | How long to wait for the Mirror Node, at most `5m` |
| `PROVIDER_GATEWAY_MODELS_REFRESH` | `5m` | Age at which the cached model list is fetched again, at most `24h` |
| `PROVIDER_GATEWAY_ACCOUNT_KEY` | empty | Private key of `PROVIDER_GATEWAY_PAY_TO`: hex, raw or DER. Setting it turns receipts on (see "Receipts"). |
| `PROVIDER_GATEWAY_PROVIDER_NAME` | required with the key | The provider's ENS name, as receipts carry it: lowercase, ending in `.eth`, at most 80 characters |
| `PROVIDER_GATEWAY_RECEIPT_TOPIC` | required with the key | Topic ID of the receipt log, from [`packages/shared/config/probono.json`](../../packages/shared/config/probono.json) |
| `PROVIDER_GATEWAY_DB_URL` | required with the key | PostgreSQL URL of the receipt database, like `postgres://provider_gateway:<PROBONO_DB_PROVIDER_GATEWAY_PASSWORD>@probono-db-hr40lv:5432/probono`. The login should own a schema of its own and have it as its `search_path` (see "Receipt database"). Not read, and no database needed, without the key. It holds the password: it is never logged, and no error contains it. |
| `PROVIDER_GATEWAY_RECEIPTS_DIR` | `receipts` | Where a gateway before PostgreSQL kept its receipt files. Read only at start, to import them (see "Receipts"); a missing folder is skipped. The Docker image sets `/var/lib/provider-gateway/receipts`. |

- The gateway checks every setting at start and reports all errors at once.
- Account and token IDs are written without leading zeros (`0.0.1234`, not `0.0.01234`); the gateway does not start otherwise.
- The payment is settled only after the upstream answers. The caller's transaction is valid for about 112 s after it signs (decision 0001, "Timing and validity window"), and verify, the upstream call and settle must all fit. Keep `PROVIDER_GATEWAY_UPSTREAM_TIMEOUT` well below that.
- The payee must not be the facilitator's fee payer; the gateway does not start if it is. The Mirror Node check requires the payee's net credit to equal the price, and a fee payer's net includes the fee. The one allowance is a staked payee: its credit may exceed the price by exactly the staking reward the Mirror Node lists for it.

## Prices

[`prices.example.json`](./prices.example.json):

```json
{
  "models": {
    "llama3.2:3b": [
      {"max_output_tokens": 512, "amount": "1000000"},
      {"max_output_tokens": 2048, "amount": "3000000"},
      {"max_output_tokens": 4096, "amount": "5000000"}
    ]
  }
}
```

- Each model has tiers in ascending order of `max_output_tokens`. `amount` is a positive integer string in the asset's smallest unit, without leading zeros. Amounts need not grow with the tier.
- `"*"` is an optional entry that prices every model without its own entry.
- A model is sold when the upstream lists it and the file prices it, by name or through `"*"`. Anything else is 404 `model_not_found`, with one message for both cases.
- The file is read once at start. The gateway does not start on an unknown key, a model listed twice, an empty model name, a model without tiers, tiers out of order, or an amount that is not a positive integer.
- An amount must fit in int64, as every Hedera amount does.

Rules the caller meets:

| Request | Price |
| --- | --- |
| `max_tokens` or `max_completion_tokens` set | The smallest tier whose `max_output_tokens` covers the limit |
| Both set | The larger of the two counts, so an upstream that reads only one cannot produce more than was paid for |
| Only `max_completion_tokens` set | Priced by it, and the gateway adds `"max_tokens"` with the same value at the start of the body, so an upstream that does not know `max_completion_tokens` is still limited |
| Neither set | The top tier, and the gateway adds `"max_tokens": <top tier>` at the start of the body; no other byte changes |
| Limit above the top tier | 400 |
| `n` above 1 | 400. `n` of 1 or `null` is accepted. |

The gateway refuses with 400 a body that two JSON parsers could read differently:

- one of `model`, `max_tokens`, `max_completion_tokens`, `stream`, `n` twice;
- a key that differs from one of these only in case, or any key containing a NUL;
- a limit that is `null`, not an integer literal (`1e3` and `1.0` are refused), or below 1;
- the keys `n_predict`, `max_new_tokens` and `best_of`, in any case, which some upstreams read as a limit or a multiplier;
- a body that is not one UTF-8 JSON object, a missing or empty `model`, a non-boolean `stream`.

## Receipts

With `PROVIDER_GATEWAY_ACCOUNT_KEY` set, the gateway posts one [`usage.receipt`](../../packages/shared/schemas/messages/usage.receipt.json) to the receipt log for every call it serves. Without the key it posts none and works as before.

- **Who posts.** The payee account, `PROVIDER_GATEWAY_PAY_TO`, signs the message and pays its fee, so the Mirror Node shows the receipt was written by the account that was paid. The account needs HBAR for the fees, even when it is paid in a token.
- **Key check.** At start the gateway derives the public key from the private key and compares it with the key the Mirror Node shows for the account. It does not start on a mismatch, or when the account has a key list or a threshold key. A wrong key would otherwise show only at the first paid call, as a receipt that can never be posted.
- **When.** After the Mirror Node confirmed the payment and before the answer is sent, the receipt is inserted into the `receipts` table of the gateway's PostgreSQL database (`PROVIDER_GATEWAY_DB_URL`). Only then does it count as queued (`"receipt":"queued"` in the log line). A background worker posts it, normally within a few seconds, and marks the row posted. A call whose answer was withheld gets no receipt.
- **A failed write does not withhold the answer.** The caller has paid and the payment is settled by then; refusing the answer would not undo it. The receipt is kept in memory instead and the worker writes it to the database as soon as the database answers; see "Receipt database" below. The log line is `ERROR` with `receipt_err`.
- **Once per payment.** The row's key is the payment and it holds the message bytes; they are never rebuilt. A second receipt for the same payment is ignored, also after the first is posted.
- **Retries cannot post twice.** Each try is a Hedera transaction ID, saved to the row before it is submitted, and the network accepts one ID once. A retry submits the same ID again. The gateway takes a new ID only when the Mirror Node shows the old one failed, or does not show it 60 s after it expired (it is valid for 120 s). If the Mirror Node cannot be asked, it waits.
- **Restarts.** Rows not yet posted are posted by the next run, which first asks the Mirror Node what became of their last try.
- Retries back off from 2 s to 1 minute and never stop. The count of failures and the time of the next try are kept in the row, so a restart or another gateway keeps the backoff. A receipt that fails three times or more is logged at `ERROR`.
- Receipts are posted one at a time per gateway, each taking a few seconds. Under sustained load they fall behind the calls; none is lost.

### Receipt database

The queue is a transactional outbox in the gateway's own PostgreSQL database, one row per receipt. It holds:

| Column | Meaning |
| --- | --- |
| `payment` | Primary key: the payment's transaction ID in Mirror Node form |
| `message` | The canonical receipt bytes (`BYTEA`), never rebuilt |
| `attempt`, `valid_start` | The Hedera transaction ID of the current try and when it became valid; both empty before the first try |
| `failures`, `next_at` | Failed tries so far; when the row may be taken again |
| `lease_token`, `lease_until` | Which worker has the row, and until when |
| `imported` | The row came from a receipt file (see "Import") |
| `queued_at`, `posted_at`, `topic_seq` | When it was queued; when it was posted and its sequence number on the topic, when known |

Guarantees:

- **Stored before queued.** The insert commits before `Record` returns; a receipt that is not in the table is never reported as queued.
- **Posted at least once.** A row stays until it is marked posted. A failed try only counts the failure and sets `next_at`.
- **Marked only after the post succeeded:** after `Submit` returned the topic's sequence number, or the Mirror Node showed the saved try as posted. Posted rows are kept, not deleted, so neither a second `Record` nor a second import can queue the receipt again. Marking is tried three times (1 s, then 2 s apart). If all three fail, the line `receipt posted but not recorded` is logged at `ERROR` with the payment, the transaction ID and the sequence number; the row stays leased, and when the lease ends the next worker finds the try posted on the Mirror Node and marks it then.
- **Never posted by two gateways at once.** A worker takes a row with `UPDATE ... WHERE payment = (SELECT ... FOR UPDATE SKIP LOCKED)` and stamps it with a random lease token and `lease_until` = PostgreSQL's `now()` + 5 minutes. Other workers skip a leased row. Saving a new try and releasing the row require the same token; a worker whose lease was taken over does not submit. A row whose worker died is taken again when its lease ends, and the new worker first asks the Mirror Node about the saved try. The lease (5 min) is longer than one try (at most 15 s lookup and 45 s submit) and than the life of a transaction ID plus the Mirror Node allowance (3 min), so an old try a stalled worker might still submit has expired by then. Several gateways may share one database. Everything that decides who owns a row or when it is due (`lease_until`, `next_at` and the tests against them) uses the database's `now()`, so a gateway with a wrong clock cannot take over a live lease. Only the validity of a Hedera transaction ID is judged by the gateway's clock, as Hedera does.

When the database is not available:

- **With receipts off** (no `PROVIDER_GATEWAY_ACCOUNT_KEY`) the gateway does not open the database at all and starts and serves as before.
- **With receipts on** the gateway still starts and serves. It connects lazily: at start it only checks that the URL can be read. The worker applies the migrations as soon as the database answers, retrying with the same backoff as a post, and starts posting once they have run.
- **A paid call is never failed for its receipt.** If the insert fails (3 s timeout), the receipt is held in memory and logged at `ERROR` with its payment and full message (the message holds hashes and the amount, nothing secret, and is meant for the public topic anyway), so it can be put back by hand if the process dies.
- **The hold is capped at 10,000 receipts.** A receipt beyond the cap is not held: it is logged in full at `ERROR` (`receipt not held`) and the call is still served.
- **Held receipts are inserted again at the start of each round,** backing off from 2 s to 1 minute while that fails. A receipt that fails is logged at `ERROR` with its payment and the error, stays held, and does not stop the others or the posting of rows already in the table. After three failures in a row the round stops trying held receipts.
- **Shutdown.** The HTTP server stops first, so paid requests in flight finish and their receipts are stored. Then the worker is stopped and waited for, for at most 30 s, and makes a final attempt to insert held receipts. Each one still held after that is logged at `ERROR` (`receipt not stored`) with its payment and message. Only then are the Hedera client and the database pool closed.
- **`/healthz` shows it.** It answers 200 `ok` when healthy, and 200 `degraded: receipts: ...` otherwise, listing what applies: `the database is not available` (the last database call failed), `N receipts are held in memory`, `the import of old receipt files failed and is retried`. It stays 200 on purpose: the container's health check and Traefik read the status, and a 503 would take the paid API off the network while it still works. The text contains no host name or error detail, since `/healthz` is public.

On Dokploy every backend service shares one PostgreSQL instance (`probono-db-hr40lv`, database `probono`), one schema per service. The gateway logs in as `provider_gateway`, which owns the schema `provider_gateway`, has `search_path = provider_gateway` set on the role and no rights on `public`; its password is `PROBONO_DB_PROVIDER_GATEWAY_PASSWORD`. The stack's `db-setup` service creates the schema and the login. The gateway does not depend on it in compose: the paid API never waits on database setup. It connects lazily and keeps retrying the migrations, so a login or schema that appears a moment later is picked up without a restart. The pool is capped at 5 connections (`MaxConns`, also over a `pool_max_conns` in the URL), so the gateway's share of the shared instance stays small; the worker uses one or two of them and each paid call one insert. The gateway writes no schema name: its tables, `receipts` and goose's `goose_db_version`, are created in the first schema of the `search_path`, which is how goose looks for its table too (it checks `current_schema()`).

Migrations are goose SQL files in [`internal/store/migrations`](./internal/store/migrations), embedded in the binary and applied at start under a PostgreSQL advisory lock of the gateway's own (goose's session locker with lock ID `0x70726f67617465`, not goose's default, which every service in the shared database would otherwise wait on), as the indexer and the auditor do theirs. `goose_db_version` records what has been applied; running them again does nothing.

#### Import of receipt files

Gateways before PostgreSQL kept each waiting receipt as `<payment>.json` in `PROVIDER_GATEWAY_RECEIPTS_DIR`. Once the migrations have run, the worker starts posting, and at every start it also reads that folder and inserts each receipt file with `ON CONFLICT (payment) DO NOTHING`, marking the row `imported`, with its saved try so the Mirror Node is asked before anything is posted again. It is idempotent: a receipt already in the table, queued or posted, is left as it is, so the files can stay. The files are only read, never changed or deleted. The import goes file by file: a file whose name is a payment but that cannot be read, or whose content is not a receipt file, is logged at `ERROR` with its name and reason, skipped and left in place. Other files are ignored. If the import as a whole fails (the folder cannot be read, or an insert fails), it is logged at `ERROR`, `/healthz` reports an import problem rather than a database one, posting goes on, and the import is retried with the usual backoff until it succeeds once. The log lines `receipt database ready` (`migrations`, `pending`) and `receipt files imported` (`imported`, `already_there`, `refused`) give the counts.

The `receipts` volume stays mounted in [`deploy/dokploy/compose.yaml`](../../deploy/dokploy/compose.yaml) for one release. Once a gateway with this code has started there and logged `receipt files imported` with `refused` 0, every file in it is in the table: in the next release remove the mount, the `receipts` volume and `PROVIDER_GATEWAY_RECEIPTS_DIR`, and the folder in the Dockerfile.

What a receipt holds:

| Field | Value |
| --- | --- |
| `provider` | `PROVIDER_GATEWAY_PROVIDER_NAME` |
| `txId` | The payment, in the Mirror Node form `0.0.x-seconds-nanos` |
| `model` | The request's `model`. A name over 64 characters cannot be put in a receipt: the call is served and the failure logged. |
| `amount` | The price paid, in the asset's smallest unit |
| `tokensIn`, `tokensOut` | `usage.prompt_tokens` and `usage.completion_tokens` of the answer; 0 where the answer has none. For a stream, the last chunk that carries `usage`. |
| `reqHash` | **Provisional.** SHA-256 of the request body as the caller sent it |
| `resHash` | **Provisional.** SHA-256 of the text of the first choice (`message.content`, or the stream's `delta.content` joined); of the empty string when there is none |
| `seed` | **Provisional.** The request's `seed`; 0 without one |
| `modelHash` | **Provisional.** 64 zeros: the gateway does not know what its upstream runs |
| `grantId` | Left out: the request does not carry one |

The schema was written for the canonical inference request (`model`, `template`, `messages`, `seed`, `temperature: 0`, `maxTokens`), and the gateway passes an OpenAI body through. The four provisional rules above are what the gateway can state truthfully today; they are not agreed with the readers of the log. Until they are, post to a scratch topic rather than the shared receipt log: a message on a topic cannot be taken back.

The message is written by [`internal/receipt`](./internal/receipt), not by `packages/shared`, so the gateway builds from its own folder. A test encodes the shared fixtures and compares the bytes.

## Errors

Errors use the OpenAI shape, `{"error": {"message": "...", "type": "...", "code": "..."}}`, with fixed messages. A facilitator's or upstream's own error text goes to the log only.

| Status | Code | When |
| --- | --- | --- |
| 400 | `invalid_request` | Body unreadable, refused by the pricing rules above, limit above the top tier, `n` above 1 |
| 402 | none: an x402 body | No payment, or a payment that is invalid, mismatched, rejected at verify or refused at settle (see "Request flow") |
| 404 | `model_not_found` | The model is not listed by the upstream or has no price |
| 404 | `not_found` | No such endpoint |
| 405 | `method_not_allowed` | Wrong method on a known path |
| 409 | `payment_replayed` | The payment is in flight, was already presented without being served, or was served for another request body; or the settled transaction was already used here. A served payment sent again with the same body gets its answer again instead (see "Replay"). |
| 413 | `body_too_large` | Body over `PROVIDER_GATEWAY_MAX_BODY_BYTES` |
| 503 | `overloaded` | `PROVIDER_GATEWAY_MAX_IN_FLIGHT` paid requests are already in progress. Sent with `Retry-After`. Not charged; the payment can be sent again. |
| 500 | `internal_error` | The 402 could not be encoded |
| 502 | `facilitator_unavailable` | `/verify` failed: unreachable, 5xx or an unexpected answer |
| 502 | `upstream_unavailable` | No model list; the upstream failed, redirected, answered 401 or 403, or sent more than 16 MiB. Not charged. |
| 504 | `upstream_timeout` | No upstream answer within `PROVIDER_GATEWAY_UPSTREAM_TIMEOUT`. Not charged. |
| upstream's 4xx or 5xx | upstream's | Passed through with the upstream's body and `Cache-Control: no-store`, except 401 and 403. Not charged. |
| 502 | `settlement_failed` | `/settle` failed: unreachable, 5xx or an unexpected answer. The answer is withheld. |
| 502 | `transaction_rejected` | The settled transaction ID is malformed, or its valid start is more than 5 minutes back or 1 minute ahead. The answer is withheld. |
| 502 | `payment_unconfirmed` | The Mirror Node did not show the expected payment as `SUCCESS` within `PROVIDER_GATEWAY_CONFIRM_TIMEOUT`, or showed another result, payee or amount, or a consensus time more than 30 s before the gateway asked for the settle. The answer is withheld. |

Types are `invalid_request_error` (400, 405, 409, 413), `not_found_error` (404) and `api_error` (5xx). An upstream 401 or 403 is about the gateway's own key, and vendors quote the key in such bodies, so the caller gets the fixed 502.

## What the caller pays for

- The payment is settled only after the upstream has answered with a 2xx. The caller pays for any 2xx answer, whatever it contains.
- Not charged: a refused request, a rejected payment, an upstream error, timeout or non-2xx status, and a caller that disconnects before the upstream answers (the upstream call is cancelled).
- Charged: a caller that disconnects after the upstream answered. Settle and the Mirror Node wait no longer follow the caller's cancellation, so a settle is never abandoned halfway.
- A payment can be taken and the answer withheld: after a `settlement_failed` (the facilitator may or may not have submitted it), `transaction_rejected`, a `payment_replayed` on the settled transaction, or a `payment_unconfirmed`, for example when the Mirror Node shows the payment only after `PROVIDER_GATEWAY_CONFIRM_TIMEOUT`. From `transaction_rejected` on, the response normally carries `PAYMENT-RESPONSE` with the transaction ID (it is left out if a field is over 128 bytes).
- What the operator sees: one log line at level `ERROR` with `outcome` `settle_failed`, `transaction_malformed`, `transaction_stale` or `confirm_failed` (`WARN` and `transaction_replay` for the repeat), the model, the amount, the payer and, after a settle, the transaction ID. For `confirm_failed`, `err` says what the Mirror Node last showed. The gateway has no refund: the operator looks the transaction up and settles it with the caller by hand.

## Replay

- A payment is identified by the SHA-256 of its decoded transaction bytes. Only canonical standard Base64 is accepted, so one transaction has one fingerprint.
- While a payment is in flight, the same payment gets 409.
- If settle is never attempted (bad request, rejected payment, upstream failure), the payment is released and the caller may send it again while it is still valid.
- Once settle has been attempted, the payment is kept for 5 minutes.
- If it was served, the same payment with the same request body (byte for byte) gets the stored answer again in those 5 minutes: the same status, body and `PAYMENT-RESPONSE`. Nothing is charged, the model is not asked and no second receipt is written. A caller that lost the answer can therefore retry safely. The log line has `outcome` `served_again`.
- Otherwise it gets 409: another body under a served payment, or a payment whose answer was withheld after the settle.
- Each settled transaction ID is kept for 10 minutes and accepted once. A settled transaction whose valid start is more than 5 minutes back or 1 minute ahead is not accepted, so it cannot come back after it is forgotten.
- The guard is in memory, in one process, and so are the stored answers: up to 5 minutes of served bodies. It is lost on restart and not shared between replicas. What still holds then: the Mirror Node must show the payment reaching consensus no earlier than 30 s before this gateway asked for its settle, so a payment that another gateway or an earlier run served more than 30 s ago is not accepted again. Inside those 30 s, two gateways with the same payee and price depend on the facilitator refusing to settle one transaction twice. Keep the host's clock in sync: one running more than 30 s ahead of the network withholds every answer.

## Log

JSON lines on stdout (`log/slog`). At start: `listening` with the address, public URL, upstream URL, network, asset and payee, and `fee payer read from the facilitator` when it was. A failed model list refresh is a `WARN` line.

One `chat completion` line per chat request:

| Field | Value |
| --- | --- |
| `outcome` | `served`, `served_again`, `payment_required`, or what stopped the request, such as `upstream_timeout` or `confirm_failed` |
| `status` | HTTP status sent |
| `model`, `amount` | Requested model; price in smallest units |
| `payment` | First 12 hex characters of the payment fingerprint |
| `payer` | Payer account, as the facilitator's `/verify` reported it |
| `reason` | The facilitator's reason for a rejected verify or settle |
| `upstream_status` | Upstream HTTP status |
| `transaction` | Settled transaction ID |
| `upstream_ms`, `settle_ms`, `confirm_ms`, `duration_ms` | Durations |
| `err` | Error text, capped at 512 bytes |
| `receipt` | `queued` when the call's receipt was stored in the receipt database |
| `receipt_err` | Why it was not; the receipt is then held in memory and the line is `ERROR` |

Level is `INFO` for a served or refused request, `WARN` for an upstream error status, a timeout and a refused settle, `ERROR` when a payment may have been taken without an answer or a dependency failed. `GET /v1/models` and `/healthz` are not logged per request. The line never holds the request or response body, the payment header or a key.

## Run

```sh
cd backend/provider-gateway
go test ./...
cp .env.example .env                    # then set the upstream and the payee
cp prices.example.json prices.json      # then set your models and prices
set -a; . ./.env; set +a
go run .
```

[`.env.example`](./.env.example) in this folder has only the gateway's settings; the root `.env.example` has them too, for running the whole stack.

Tests use `httptest` fakes and never call a real facilitator, Mirror Node or model. [`main_test.go`](./main_test.go) runs the real handler and clients against fakes and checks that the upstream key, the payment header and the transaction bytes appear in no response and no log line. The outbox's unit tests in [`internal/receipt`](./internal/receipt) use an in-memory queue and need no database.

The store tests in [`internal/store`](./internal/store) run against a real PostgreSQL and are skipped unless `PROVIDER_GATEWAY_TEST_DATABASE_URL` is set. That URL is an administrator's. The tests use it to set the database up as on Dokploy: a role `provider_gateway` (test password `provider_gateway_test`) owning the schema `provider_gateway`, with `search_path = provider_gateway` on the role and no rights on `public`. Then they run as that role. `TestSchemaOfItsOwn` checks that `goose_db_version` and `receipts` land in `provider_gateway` and that the role cannot create tables in `public`. Every other test runs as the role in a throwaway schema it owns, dropped afterwards. They cover the migrations, enqueue, claim, post and mark, the lease, two gateways on one database never posting a receipt twice, a failed post kept for retry under the same try, and the import of receipt files:

```sh
docker run -d --rm --name provider-gateway-test-db -p 127.0.0.1:55432:5432 \
  -e POSTGRES_USER=gateway -e POSTGRES_PASSWORD=gateway -e POSTGRES_DB=gateway postgres:17-alpine
PROVIDER_GATEWAY_TEST_DATABASE_URL=postgres://gateway:gateway@127.0.0.1:55432/gateway go test -race -count=1 ./...
docker stop provider-gateway-test-db
```

For `go run` with receipts on, any PostgreSQL 17 database works; set `PROVIDER_GATEWAY_DB_URL` to it. The gateway creates its tables itself, in the first schema of the login's `search_path`.

CI ([`.github/workflows/provider-gateway.yml`](../../.github/workflows/provider-gateway.yml)) runs on pull requests and pushes to `main` that touch this folder. It checks `gofmt` and that `go mod tidy` changes nothing, then runs `go vet` and `go test -race`, with a `postgres:17-alpine` service for the store tests.

### With the simple adapter as upstream

Run the [simple adapter](../simple-adapter) on `127.0.0.1:8085`, then in the gateway's `.env`:

```sh
PROVIDER_GATEWAY_UPSTREAM_URL=http://127.0.0.1:8085/v1
PROVIDER_GATEWAY_UPSTREAM_KEY=<the adapter's SIMPLE_ADAPTER_SECRET>
```

The gateway learns the adapter's model names from its `GET /v1/models`. Price them by name (`claude-opus-5-5`, or an alias such as `gpt`) or with a `"*"` entry:

```json
{"models": {"*": [{"max_output_tokens": 1024, "amount": "1000000"}, {"max_output_tokens": 8192, "amount": "5000000"}]}}
```

- The adapter refuses a request without `max_tokens` or above `SIMPLE_ADAPTER_MAX_TOKENS`. Keep the top tier at or below that limit, since a request without a limit gets the top tier's `max_tokens`.
- The adapter accepts only `model`, `messages`, `max_tokens`, `seed`, `temperature` and `"stream": false`. A request with `max_completion_tokens`, `n` or `"stream": true` gets the adapter's 400, passed through and not charged.

## Docker

From this folder, with a filled-in `.env` and `prices.json`:

```sh
make run     # rebuild the image, replace the container, wait for /healthz
make logs    # follow the logs
make stop    # remove the container
```

- `make run` mounts `./prices.json` read-only at `/etc/provider-gateway/prices.json` (`PRICES=...` for another file) and stops early if `.env` or the price file is missing.
- It publishes the gateway on `127.0.0.1:8083` (`PORT=...`, `HOST=...`). The gateway speaks plain HTTP and the payment header is a signed transaction in transit: put a TLS proxy in front of it and set `PROVIDER_GATEWAY_PUBLIC_URL` to the proxy's address. `HOST=0.0.0.0` publishes it on every interface.
- It passes `-e PROVIDER_GATEWAY_ADDR=0.0.0.0:8083` and the price file path after `--env-file`, so a `.env` that sets them for `go run` does not break the container.
- It waits up to 30 s for `/healthz`, since the gateway reads the fee payer from the facilitator before it listens, and prints the container's last log lines if the gateway exits at startup.
- Docker context: Colima's default profile when it is running, otherwise the current context. `DOCKER_CONTEXT=...` overrides both.
- Inside the container, `127.0.0.1` is the container itself. An upstream on the host or in another container must be reached by a name the container can resolve. For the simple adapter in Docker, put both on one network:

```sh
docker network create provider-node
(cd ../simple-adapter && make run) && docker network connect provider-node simple-adapter
make run NETWORK=provider-node    # with PROVIDER_GATEWAY_UPSTREAM_URL=http://simple-adapter:8085/v1
```

A new adapter container is not on the network: run `docker network connect` again after each adapter `make run`.

The same by hand:

```sh
cd backend/provider-gateway
docker build -t provider-gateway .
docker run --rm -p 127.0.0.1:8083:8083 --env-file .env \
  -v "$PWD/prices.json:/etc/provider-gateway/prices.json:ro" provider-gateway
```

- The image sets `PROVIDER_GATEWAY_ADDR=0.0.0.0:8083` and `PROVIDER_GATEWAY_PRICES_FILE=/etc/provider-gateway/prices.json`. With the root `.env`, add `-e` for either if it is set there; `-e` wins.
- With receipts on, `PROVIDER_GATEWAY_DB_URL` must name a database the container can reach: `127.0.0.1` inside the container is the container itself. On Dokploy the gateway joins the external network `probono-db` to reach the shared instance `probono-db-hr40lv` (see [`deploy/dokploy/compose.yaml`](../../deploy/dokploy/compose.yaml)).
- The image holds no prices and no `.env`. The price file must be readable by uid 65532.
- Distroless static (Debian 13, nonroot) with CA certificates, running as uid 65532. Base images are pinned by digest.
- `.dockerignore` sends only `go.mod` and the Go sources. `.env`, `*.pem`, `*.key`, `keys/`, JSON and Markdown files stay out, even inside `internal/`.
- `HEALTHCHECK` runs `/provider-gateway healthcheck`, which asks `/healthz` on the address in `PROVIDER_GATEWAY_ADDR` (the loopback when it listens on every interface): the image has no shell or curl. Docker, docker-compose and Coolify show the container as healthy from it.

## Security

- **The upstream key** goes only to the configured upstream host as a bearer token. Redirects are not followed. In an upstream body returned to the caller, every occurrence of the key is replaced with `[redacted]`, and a 401 or 403 body is never returned. Errors from the upstream client never contain a response body, and the upstream URL cannot carry credentials or a query, so the startup log line is safe.
- **The payment header** is never logged or echoed. Errors about it are fixed strings; only a 12-character prefix of its fingerprint is logged. A facilitator answer that quotes the payment is withheld from the log.
- **No Hedera key without receipts.** To be paid, the gateway only names the payee account and never signs. The facilitator submits the transaction and its fee payer pays the fee.
- **With receipts, the gateway holds the payee's private key**, in a public-facing process. A Hedera account has one key for everything: the key that signs receipts can also spend the balance. Use an account made for this provider and move its earnings to an account whose key is not on the server. The key is read once at start and kept by the Hedera SDK client; it is not logged, and no error from the receipt code contains it. Pass it as a secret, never in an image or a committed file.
- The gateway sends its own requirements to the facilitator and checks the Mirror Node record itself: transaction ID, result `SUCCESS`, and the payee's exact credit in the configured asset.
- Values from the caller, the facilitator and the Mirror Node are capped before they reach a log line or `PAYMENT-RESPONSE`.

## Not built / not verified

- No manifest (`GET /manifest`). Prices come from a file; the loader is marked `TODO` for prices from the manifest or a provider tool.
- Receipts: `reqHash`, `resHash`, `seed` and `modelHash` follow provisional rules, and `grantId` is never set (see "Receipts").
- No real testnet payment has been made against this code yet. Tests use fakes; the wire format comes from the spike in decision 0001.
- Token assets such as USDC are implemented in the Mirror Node check (`token_transfers`) but never exercised, here or in the spike.
- The replay guard is in memory: lost on restart, not shared between replicas.
- A receipt whose insert failed is held only in memory until the database answers. If the process dies before that, it survives only as its `ERROR` log line (payment and message), to be put back by hand.
- One upstream per gateway.
- No rate limiting. `PROVIDER_GATEWAY_MAX_IN_FLIGHT` caps paid requests in progress, but a caller with a funded account can make the model run without paying: by presenting one transaction under several byte forms, by emptying the account before the settle, or with a request the upstream fails on. The answer is never sent in those cases, and the model's time is lost.
- No refund for a payment taken without an answer; see "What the caller pays for".
- The Docker image has not been built in this change.
