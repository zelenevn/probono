# Policy signer

The service that holds the policy key and the refund key. It opens grant accounts, works out from the public ledger alone what state each grant is in, and decides whether one payment from a grant may happen; if so it builds the transfer and signs it with the policy key. There is no smart contract: `POST /payments` is the spending limit.

Nothing here treats the service's memory or disk as the truth about money. Every answer about a grant is computed from the Mirror Node and the request feed on each request. The one file the service keeps, the grant registry, is an index and can be rebuilt from the ledger. The one thing held in memory, the open reservations, is rebuilt from the receipt log at startup.

TypeScript on Node 22.18 or later, no framework (`node:http`). Hedera testnet only.

## Run it

```sh
cd packages/shared && npm install && npm run build
cd ../../services/signer && npm install
npm start
```

`npm start` reads the repo-root `.env` and listens on the host and port of `POLICY_SIGNER_URL` (default `http://localhost:8081`). With the default it accepts connections from this machine only.

## Environment

| Variable | Needed | Meaning |
| --- | --- | --- |
| `HEDERA_OPERATOR_ID`, `HEDERA_OPERATOR_KEY` | yes | Pays for account creation; its account is also the one whose debits count as refunds and whose `grant.closed` counts. DER hex, or raw hex whose type is read from the Mirror Node |
| `POLICY_KEY` | yes | Policy private key, DER hex |
| `REFUND_KEY` | yes | Refund private key, DER hex, different from the policy key |
| `POLICY_SIGNER_TOKEN` | yes, new | Bearer token for `POST /grants`, at least 32 characters |
| `POLICY_SIGNER_URL` | no | Listen address, default `http://localhost:8081` |
| `GRANT_REGISTRY_PATH` | no, new | Registry file, default `services/signer/.data/grants.json` (git-ignored) |
| `MAX_OPEN_GRANTS` | no | Most grants that may count as open at once, default 50 |
| `PROVIDER_DIRECTORY_PATH` | no, new | The stand-in provider directory, see "Resolving the provider's name". Unset: every payment is refused with `resolver_failed` |
| `PER_CALL_CAP_USDC` | no, new | Most one payment may move, in whole USDC with at most 6 decimals (`1.00` is 1,000,000 units). Unset: no cap beyond the plan's unit price. Zero, negative or more than 6 decimals: the service refuses to start |
| `HEDERA_NETWORK`, `HEDERA_MIRROR_URL`, `HEDERA_USDC_TOKEN_ID`, `REQUEST_FEED_TOPIC_ID`, `RECEIPT_LOG_TOPIC_ID` | no | Optional; if set they must equal testnet and the `@probono/shared` config, or the service refuses to start. The `0.0.xxxxx` placeholders count as unset. `RECEIPT_LOG_TOPIC_ID` is checked from this task on |

The network, Mirror Node, USDC token, request feed, receipt log and facilitator fee payer come from `@probono/shared`. Error messages never contain a key or the token.

## API

| Method and path | Answer |
| --- | --- |
| `GET /healthz` | `200 {"status":"ok"}` |
| `GET /policy-key` | `200 {"type":"ED25519","key":"<raw public key hex>"}` |
| `POST /grants` | Needs `Authorization: Bearer <POLICY_SIGNER_TOKEN>` and `Content-Type: application/json`. Body `{"labGrantKey":"<public key>","labAccountId":"0.0.x"}`. `201 {grantId, accountId, transactionId, key}` |
| `GET /grants/:id` | `200` with the grant's state, see below; `404` for a grant this service did not open |
| `POST /payments` | Needs `Content-Type: application/json` and the lab's signature in `X-Probono-Signature`. `200` with a decision, see "Payments" |

`labGrantKey` is raw ED25519 hex (64), compressed ECDSA hex (66) or DER hex. It must not be the policy or the refund key. Following decision 0001, the lab generates it per grant and uses it nowhere else; the service cannot check that.

Errors are `{"error":"<code>","detail":"<text>"}`:

| Status | Code | When |
| --- | --- | --- |
| 400 | `invalid_request`, `invalid_json` | Missing or unknown fields, a bad key or account ID, a body that is not JSON |
| 400 | `stale_request` | `POST /payments` whose `requestedAt` is more than 60 seconds from the signer's clock |
| 401 | `unauthorized` | `POST /grants` without the bearer token, or with a wrong one; `POST /payments` without a valid signature by the grant's lab key, or for a grant this service did not open (the same answer, so it does not reveal whether the grant exists) |
| 404 | `unknown_grant` | `GET /grants/:id` for a grant this service did not open |
| 404 | `not_found` | Any other path |
| 405 | `method_not_allowed` | A method a path does not serve, such as `GET /grants` or `POST /policy-key` |
| 409 | `too_many_open_grants` | `MAX_OPEN_GRANTS` grants count as open, see below |
| 409 | `request_id_reused` | `POST /payments` with a `requestId` already used for this grant with a different body |
| 413 | `body_too_large` | Body over 16 KiB |
| 429 | `too_many_requests` | `POST /payments` for a grant that already had 120 decisions in the last 60 seconds, see "The rate limit" |
| 415 | `unsupported_media_type` | `POST /grants` or `POST /payments` with a content type other than `application/json` |
| 502 | `mirror_unavailable` | Any Mirror Node failure, timeout or malformed answer |
| 502 | `decision_not_published` | `POST /payments` whose decision could not be posted to the receipt log; nothing was signed and nothing stays reserved, so the same request can be sent again |
| 500 | `internal_error` | Anything else, logged; the detail is not returned |

### Who may open a grant

`POST /grants` makes the operator pay for an account, so it needs the bearer token from `POLICY_SIGNER_TOKEN`. The token is compared in constant time (both sides are hashed with SHA-256 and compared with `timingSafeEqual`); a missing, wrong or non-Bearer header gets 401, and nothing is created. Only `application/json` bodies are accepted (a `charset` parameter is fine); anything else gets 415, which also stops a browser form or a `text/plain` request from another site. The reads (`/healthz`, `/policy-key`, `GET /grants/:id`) need no token. The token proves the caller knows the secret, not which lab it is: `labAccountId` is taken as given.

### The open-grant limit

Before creating an account the service counts, from the ledger, the grants that are still open, and refuses with 409 at `MAX_OPEN_GRANTS` (default 50). A grant counts when it is:

- `awaiting_request` and its account is at most 30 minutes old;
- `open`;
- `active` and `spendBy` has not passed.

It does not count when it is `awaiting_request` and older than 30 minutes, `expired`, `closed`, or `active` past `spendBy`. A grant whose state cannot be read (any Mirror Node failure) counts as open, and the count goes on with the next grant; if the request feed cannot be read, every grant counts as open. A read failure therefore never lets more grants through. Requests are handled one at a time, so concurrent requests cannot slip past the limit.

## The grant account

Created with:

- key `KeyList[policy, KeyList[lab, refund] threshold 1]`: `policy AND (lab OR refund)`, chosen in decision 0001, section "Nested grant key". Built in exactly one place, `buildGrantKey` in `src/grant-key.ts`;
- one automatic token association, so the first USDC transfer associates USDC;
- zero HBAR. The facilitator pays payment fees and the operator pays refund fees, so the account needs none;
- account memo `probono:grant:<grantId>`;
- transaction memo `probono:grant:<grantId> lab:<labAccountId>`.

`grantId` is `grant-` and 16 hex characters, inside the shared ID pattern `^[a-z0-9-]{4,40}$`.

### Checking the key before funding

`checkGrantKey(mirrorKey, policyKeyHex)`, exported from `@probono/signer/grant-key-check`, is a pure function with no dependencies. Give it the `key` object the Mirror Node returns for the account (`GET /api/v1/accounts/<id>`) and the policy key from `GET /policy-key`. It decodes the protobuf itself and answers either `{ ok: true, keys: { policy, lab, refund } }` or `{ ok: false, reason, detail }`:

| Reason | Meaning |
| --- | --- |
| `malformed_key` | Not a `ProtobufEncoded` key, bad hex, truncated, trailing bytes, unknown fields |
| `wrong_structure` | Anything but a two-entry all-required key list of one simple key and a 1-of-2 threshold over two simple keys. The flat 2-of-3 key is refused here |
| `duplicate_keys` | Two of the three keys are the same |
| `policy_key_mismatch` | The first key is not the given policy key |

A donor should also compare `keys.lab` with the lab key the lab announced, when it has one.

## The registry

At startup the service rebuilds the registry from the ledger and uses that; if the rebuild fails, it refuses to start. `.data/grants.json` (`{ "version": 1, "grants": [{ grantId, accountId, labGrantKey, labAccountId }] }`, written atomically) is only a cache of the result. A missing file is normal, and the file's contents are never read at startup. The rebuild reads:

- the operator's successful `CRYPTOCREATEACCOUNT` transactions whose transaction memo is `probono:grant:<grantId> lab:<labAccountId>`;
- the created account's memo must be `probono:grant:<grantId>`, and the account must not be deleted;
- its key must pass `checkGrantKey` with this service's policy key; the lab grant key is read from it.

The lab account ID is not visible on the account itself, so it travels in the creation transaction's memo. Accounts that look like grants but fail a check are listed as skipped, with the reason. Grant accounts whose key names another policy key are listed separately as belonging to another policy key; they are not ours, and they are not counted as skipped (the network tests create such accounts on every run). Two accounts claiming one grant ID stop the rebuild.

When registration fails after the account was created, the service logs the grant ID, the account ID and the transaction ID; the next startup picks the account up from the ledger.

```sh
npm run registry:rebuild            # compare; exit 1 if the ledger and the file differ
npm run registry:rebuild -- --write # merge the ledger into the file
```

`--write` merges: an entry the ledger also holds is replaced by the ledger's version, an entry only the file holds is kept, and the ledger's other entries are added. No entry is dropped. Either way the script lists what it skipped and exits 1 if it skipped anything.

## A grant's state

`deriveGrantState` in `src/grant-state.ts` is pure: terms, USDC transfers, topic messages, balance and the current time go in, the state comes out. `src/ledger.ts` fetches the inputs; `GET /grants/:id` calls it on every request, with no cache.

**Terms** come from the first `grant.request` on the request feed, by sequence number, whose `grantId` and `account` match the grant and whose payer is the registered lab account. Later requests and requests from other accounts are ignored.

**Credits** to the grant account, ordered by consensus time, each transaction ID counted once:

- one debited account, after the terms: a contribution from that account, accepted up to the remaining gap to the budget, the rest excess;
- the contribution that brings the accepted total exactly to the budget activates the grant, if its consensus time is not after `fundBy`. After activation every contribution is entirely excess;
- after `fundBy` on a grant not yet activated: entirely excess;
- several or no debited accounts, or before the terms (or with no terms): irregular, entirely excess, listed under `irregular`.

`grant.funding` messages are ignored.

**Debits**, by the account in the transaction ID (the fee payer):

- the facilitator's fee payer (`0.0.7162784`): a payment, counted as spent;
- the operator: a refund;
- any other account: unexpected, listed under `unexpectedDebits`; the grant is reported as not conserving.

| State | Rule |
| --- | --- |
| `awaiting_request` | No valid `grant.request` |
| `open` | Terms, not activated, `fundBy` not passed |
| `active` | Activated, no `grant.closed` from the operator names it |
| `expired` | `fundBy` passed without activation; every contribution is owed back |
| `closed` | Activated, and a `grant.closed` from the operator names it |

`spendingAllowed` is true when the state is `active`, `spendBy` has not passed (equal is still allowed), no `grant.result` from the lab account names the grant, and the grant has no unexpected debit. A deadline passes when the time is strictly after it.

`spendingRefusal` names why spending is not allowed, checked in this order: `grant_not_active` (not `active`, including no terms), `grant_past_spend_by`, `grant_result_posted`, `grant_unexpected_debit`; it is `null` exactly when `spendingAllowed` is true.

`GET /grants/:id` returns the state, `spendingAllowed`, the terms, the account, `received`, `accepted`, `excess`, `spent`, `refunded`, `unexpected`, `balance`, `reserved`, `spendable`, `checkHolds`, `conserving`, and the lists `reservations`, `contributions`, `irregular`, `payments`, `refunds` and `unexpectedDebits`. Amounts are decimal strings in USDC's smallest unit; all arithmetic is BigInt, and Mirror Node amounts are parsed without passing through a JavaScript number. `reserved`, `spendable` and `reservations` (`{ transactionId, amount, lapsesAt }`, the open ones only) come from `spendable` in `src/reservations.ts`, the same function the payment decision uses.

### The check

`checkHolds` is `received = spent + refunded + unexpected + balance`, with `balance` as the Mirror Node reports it. `conserving` is `checkHolds` and no unexpected debit. `checkHolds` is informational: it does not gate spending. An unexpected debit does.

**The check can be false for a few seconds without anything being wrong.** The transaction list and the balance are two Mirror Node requests. A transfer that lands between them, or that one endpoint shows before the other, makes the two sides differ until the Mirror Node catches up, usually within 2 to 5 seconds. A check that stays false is a real finding.

## Payments

The flow follows decision 0001 ("Recommended design"): the lab's agent gets a provider's 402, asks this service for the payment, the service checks it, builds the transfer itself and signs it with the policy key, the lab checks the bytes and countersigns with its grant key, and the provider hands the transfer to the facilitator. The service never signs bytes someone else built.

### The request

`POST /payments`, `Content-Type: application/json`, body:

| Field | Type | Meaning |
| --- | --- | --- |
| `requestId` | string, `^[a-z0-9-]{4,40}$` | Chosen by the caller; makes the call safe to repeat |
| `grantId` | string, same pattern | The grant to pay from |
| `provider` | ENS name, `^([a-z0-9]([a-z0-9-]*[a-z0-9])?\.)+eth$`, at most 80 | The provider's name, as in the grant's plan |
| `model` | string, 1 to 64 characters | The model, as named in the grant's plan |
| `amount` | string, `^(0\|[1-9][0-9]{0,18})$` | USDC in the smallest unit, as the provider quoted it |
| `asset` | account ID | Token ID from the quote |
| `payTo` | account ID | Account from the quote |
| `feePayer` | account ID | The facilitator's fee payer from the quote (`extra.feePayer`) |
| `requestedAt` | integer | Unix seconds |

Every field is required and no other field is allowed.

**The signature.** Sign the canonical JSON bytes of the body (`canonicalBytes` from `@probono/shared`: keys sorted, no whitespace, UTF-8) with the lab grant key registered when the grant was opened, and send the signature as 128 hex characters in `X-Probono-Signature`. An ED25519 key signs the bytes directly; an ECDSA (secp256k1) key signs as the Hedera SDK's `PrivateKey.sign` does (keccak-256 of the bytes), as `r || s`. The service parses the body and checks the signature over the canonical form of what it parsed, so the order the caller writes the fields in does not matter.

```ts
const body = { requestId, grantId, provider, model, amount, asset, payTo, feePayer, requestedAt }
const signature = Buffer.from(labGrantKey.sign(canonicalBytes(body))).toString('hex')
await fetch(`${signer}/payments`, {
  method: 'POST',
  headers: { 'content-type': 'application/json', 'x-probono-signature': signature },
  body: JSON.stringify(body),
})
```

A malformed body (400 `invalid_request`), a missing or wrong signature or an unknown grant (401 `unauthorized`), and a `requestedAt` more than 60 seconds from the service's clock (400 `stale_request`) get an error and nothing else: the ledger is not read, nothing is published and nothing is reserved.

### The answer

Both answers are `200`; a refusal is a decision, not an error.

```json
{ "approved": true, "transactionId": "0.0.7162784-1796395245-064640657", "transaction": "<Base64>", "lapsesAt": 1796395381 }
{ "approved": false, "reason": "over_budget" }
```

`transactionId` is in Mirror Node form; `transaction` is the frozen transfer, signed with the policy key, ready for the lab to check and countersign (`Transaction.fromBytes`, `sign`, `toBytes`, without freezing again); `lapsesAt` is the Unix second after which the payment can no longer settle and its reservation ends.

### The decision

The checks run in this order and stop at the first that fails:

| # | Check | Reason code |
| --- | --- | --- |
| 1 | The grant may spend now (`spendingRefusal`, see "A grant's state") | `grant_not_active`, `grant_past_spend_by`, `grant_result_posted`, `grant_unexpected_debit` |
| 2 | `asset` is the configured USDC token | `wrong_asset` |
| 2 | `feePayer` is the configured facilitator's fee payer | `wrong_fee_payer` |
| 3 | The plan has a line for this `provider` and `model` (the first such line counts) | `not_in_plan` |
| 4 | The resolver answers without a resolver error | `resolver_failed` |
| 4 | The name resolves | `provider_not_found` |
| 4 | It resolves to `payTo` | `payee_mismatch` |
| 4 | Its status is exactly `active`: `delisted` has its own reason, any other value is refused | `provider_delisted`, `provider_status_unknown` |
| 5 | `amount` is positive | `amount_not_positive` |
| 5 | `amount` is not above that plan line's unit price | `amount_above_unit_price` |
| 5 | `amount` is not above `PER_CALL_CAP_USDC`, when that is set | `amount_above_call_cap` |
| 6 | spent + reserved + `amount` is not above the budget | `over_budget` |

The list is `paymentRefusals` in `src/decide-payment.ts`. Check 6 uses `spendable(ledger, reservations, now)` in `src/reservations.ts`, which `GET /grants/:id` also uses: budget minus spent minus the open reservations, never below zero.

An approved payment is built from the checked values only: one debit of `amount` USDC from the grant account and one credit of the same to `payTo`, a transaction ID generated for `feePayer`, a 120-second validity, frozen for the testnet nodes and signed with the policy key (`src/payment-transfer.ts`).

### Reservations

Between signing a payment and seeing it on the ledger the money is promised but not yet spent. A reservation holds it: grant, amount, transaction ID and `lapsesAt`, the transaction's valid start plus 120 seconds (after which it cannot settle) plus 15 seconds for the Mirror Node, rounded up to a whole second.

- A reservation counts until the ledger shows its transaction as a payment out of the grant, or until `lapsesAt` has passed. Both are judged against the same ledger read, so a payment is never counted both as reserved and as spent. It is counted as neither only if the Mirror Node shows it more than 15 seconds after it could last settle.
- Decisions for one grant are taken one at a time, from reading the ledger through to making the reservation (`oneAtATimePerKey` in `src/serialized.ts`). Different grants do not wait for each other. Signing and publishing happen after the reservation is made, outside that turn.
- An approved transfer is signed first and returned only after its decision is published. If signing fails, the reservation is released, nothing is published, and the answer is 500. If publishing fails, the reservation is released and the answer is 502 `decision_not_published`; the signed bytes are dropped, never returned. A refusal that cannot be published is also a 502. In both failures the same `requestId` can be sent again.

### Repeating a request

The same `requestId` with the same body for the same grant returns the first answer and reserves nothing more, also when the repeats arrive at the same time. An approval is remembered until it lapses, a refusal for 60 seconds after its `requestedAt` (after which the same body is stale anyway). The same `requestId` with a different body is 409 `request_id_reused`. A request that ended in an error (for example 502) is not remembered, so it can be sent again. The memory is per process; see "After a restart".

### The rate limit

A grant gets at most 120 decisions in any 60 seconds (`MAX_DECISIONS_PER_GRANT` in `src/payments.ts`). Each new authenticated request that is not stale counts, whether it ends approved, refused or in an error. The 121st gets 429 `too_many_requests`: the ledger is not read, nothing is published and nothing is reserved. The limit exists because every decision costs a Mirror Node read and an HCS message the operator pays for. A repeated `requestId` answered from memory does not count, other grants are not affected, and the count is per process, so a restart starts it again.

### Publishing

Every decision on an authenticated request is posted from the operator's account to the receipt log (`RECEIPT_LOG_TOPIC_ID`, the shared config's receipts topic) as a `policy.decision`: the grant, the provider's name, the amount, `approved`, and either `txId` or `reason`. `resolvedAccount` and `ensBlock` are present when the name was looked up and resolved (checks 4 to 6), and absent for refusals before that.

### After a restart

The receipt log is the durable record of promises. At startup, after the registry is rebuilt, the service waits ten seconds for the Mirror Node, reads the receipt log from 135 seconds ago onward, and rebuilds a reservation for each approved `policy.decision` posted by the operator for a grant in its registry whose payment has not lapsed. Only then does it listen. If the log cannot be read, it refuses to start. A rebuilt reservation whose payment is already on the ledger is not counted, by the same rule as above.

**Request IDs are not rebuilt after a restart.** The memory of `requestId`s lives only in the process; the receipt log does not carry them. A repeat of a request approved just before the restart is therefore decided again and, if there is room, approved with a new transaction. Both transfers can then settle. Each is counted against the budget, so the budget still holds, but the lab can pay twice for one call; its tool should not resend a request after it has received an approval.

### Resolving the provider's name

The decision needs, for an ENS name, its account, its status and the Sepolia block the answer was read at (`ResolveProvider` in `src/provider-resolver.ts`). `@probono/shared` has no such resolver yet, so the service uses a stand-in, `providerDirectoryStandIn`, which reads a JSON file named by `PROVIDER_DIRECTORY_PATH` on every lookup:

```json
{
  "block": 7123456,
  "providers": {
    "node-1.probono.eth": { "account": "0.0.11718303", "status": "active" },
    "node-2.probono.eth": { "account": "0.0.11718304", "status": "delisted" }
  }
}
```

A name not in `providers` does not resolve (`provider_not_found`). A missing or malformed file, or no `PROVIDER_DIRECTORY_PATH`, is a resolver failure (`resolver_failed`), never an approval. Statuses are read as written: only exactly `active` can be approved, `delisted` is refused as `provider_delisted`, and anything else (`Delisted`, `paused`) as `provider_status_unknown`. This is checked in the decision, so it holds for any resolver.

A resolver reports a failure by throwing `ProviderResolverError`. The decision refuses with `resolver_failed` and logs the cause with the grant and the provider. Any other error is treated as a bug: it is not turned into a refusal, nothing is published or reserved, and the answer is 500. The real resolver must wrap its own failures (an RPC timeout, a bad answer) in `ProviderResolverError`. The `block` is published as `ensBlock` but means nothing here; it is not read from Sepolia. The real resolver replaces the stand-in in `providerResolver` in `src/app.ts` without touching the checks.

## Reading the Mirror Node

- An account's transactions are read from its `created_timestamp` onward. Reading from the start of the ledger would cross many empty pages, because this endpoint returns empty pages that still carry a `next` link.
- `links.next` is followed until it is null, including through empty pages, for at most 50 pages; past that the read fails. A `next` link to another host or another path fails the read.
- Every request times out after 10 seconds. A failed request, a non-2xx status, a body that is not JSON or does not have the expected shape throws `MirrorNodeError`, which the API turns into 502. A failure is never read as "no transactions" or "zero balance".
- The request feed is read with the shared `readTopic`. The receipt log is read from a consensus time onward with `fetchTopicMessagesSince`, which skips messages that are not valid shared messages.

## Tests

| Command | What it does |
| --- | --- |
| `npm run check` | Type-check, Biome, unit tests; offline |
| `npm run test:coverage` | Unit tests with coverage |
| `npm run test:network` | Runs against testnet with the root `.env` |

`npm run test:network` reads only `HEDERA_OPERATOR_ID` and `HEDERA_OPERATOR_KEY` from the root `.env`. Each run generates a throwaway policy key, refund key and bearer token, creates its own scratch topics, and keeps its registry in a temporary directory. It never uses `POLICY_KEY`, `REFUND_KEY`, `POLICY_SIGNER_TOKEN` or the two topics in the shared config. It runs two files; `npm run test:network -- test/network/payments.test.ts` runs one.

`test/network/signer.test.ts` spends, from the operator: one lab account with 3 HBAR, one scratch topic, four grant accounts at about 1.5 HBAR in fees each, two `grant.request` messages on the scratch topic, and 0.025 USDC moved into one grant account, where it stays.

`test/network/payments.test.ts` spends, from the operator: one lab account with 3 HBAR, one payee account with no HBAR, two scratch topics (request feed and receipt log), one grant account (about 1.5 HBAR in fees), one `grant.request` from the lab account, eleven `policy.decision` messages on the scratch receipt log, and 0.020002 USDC into the grant account. Of that, 0.01 USDC is paid to the payee through Blocky402, which pays that transaction's fee; the rest stays in the grant account. It also writes a throwaway provider directory. It opens and funds a grant, checks that malformed, unsigned, wrongly signed and stale requests get a 4xx and reserve nothing, gets eight refusals with their reasons, has one payment approved, countersigns it with the lab grant key and settles it through the facilitator's `/verify` and `/settle`, waits until the grant shows it as spent and no longer reserved, holds a second approval open and checks that the reservations rebuilt from the receipt log equal the open ones, gets `over_budget`, and finally reads the scratch receipt log: eleven valid `policy.decision` messages from the operator.

The grant test starts from a registry rebuilt from the ledger (empty, since the policy key is new), checks that `POST /grants` without the token gets 401, and opens four grants through the HTTP API. It checks the first account's key with `checkGrantKey` and shows an `awaiting_request`, an `active` (0.02 budget funded with 0.01 and 0.015) and an `expired` grant. Finally it rebuilds the registry from the ledger, which must equal the file and match what a startup rebuild gives. The IDs it used are written to `evidence.json` in the run's temporary directory, whose path it prints.

## Files

| File | Holds |
| --- | --- |
| `src/grant-key.ts` | `buildGrantKey`, `describeGrantKey` |
| `src/grant-key-check.ts` | `checkGrantKey`, pure, for donors |
| `src/grant-id.ts` | `newGrantId` |
| `src/open-grant.ts` | `POST /grants`: validation, the open-grant limit (one request at a time), account creation, registration |
| `src/server.ts` | HTTP routes, the bearer token and content-type checks, error mapping |
| `src/hedera.ts` | The SDK account creation |
| `src/registry.ts` | The registry file |
| `src/registry-rebuild.ts`, `src/rebuild-command.ts`, `scripts/rebuild-registry.ts` | Rebuilding the registry from the ledger |
| `src/grant-state.ts` | `deriveGrantState`, pure |
| `src/ledger.ts` | Fetches the inputs, counts grants toward the limit, shapes the response |
| `src/reservations.ts` | `spendable`, `lapseOf`, `ReservationStore` |
| `src/payment-request.ts` | Parsing the payment request, the signature, the clock window |
| `src/decide-payment.ts` | `decidePayment`, the checks and their reason codes |
| `src/payment-transfer.ts` | Building, freezing and signing the transfer |
| `src/payments.ts` | `POST /payments`: authentication, repeated requests, one decision per grant at a time, reservation, publishing, signing |
| `src/decision-log.ts` | The `policy.decision` message, publishing it, rebuilding reservations from the log |
| `src/provider-resolver.ts` | `ResolveProvider` and the stand-in provider directory |
| `src/mirror.ts` | Mirror Node reads |
| `src/settings.ts` | Environment |
| `src/app.ts`, `src/main.ts` | Wiring; start with the registry rebuilt from the ledger and the reservations rebuilt from the receipt log |
