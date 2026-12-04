# Policy signer

The service that holds the policy key and the refund key. This first half opens grant accounts and works out, from the public ledger alone, what state each grant is in. Deciding and signing payments is the next task.

Nothing here treats the service's memory or disk as the truth about money. Every answer about a grant is computed from the Mirror Node and the request feed on each request. The one file the service keeps, the grant registry, is an index and can be rebuilt from the ledger.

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
| `POLICY_SIGNER_URL` | no | Listen address, default `http://localhost:8081` |
| `GRANT_REGISTRY_PATH` | no, new | Registry file, default `services/signer/.data/grants.json` (git-ignored) |
| `MAX_OPEN_GRANTS` | no, new | Most grants that may be open at once, default 5 |
| `HEDERA_NETWORK`, `HEDERA_MIRROR_URL`, `HEDERA_USDC_TOKEN_ID`, `REQUEST_FEED_TOPIC_ID` | no | Optional; if set they must equal testnet and the `@probono/shared` config, or the service refuses to start. The `0.0.xxxxx` placeholders count as unset |

The network, Mirror Node, USDC token, request feed and facilitator fee payer come from `@probono/shared`. Error messages name a variable, never its value.

## API

| Method and path | Answer |
| --- | --- |
| `GET /healthz` | `200 {"status":"ok"}` |
| `GET /policy-key` | `200 {"type":"ED25519","key":"<raw public key hex>"}` |
| `POST /grants` | Body `{"labGrantKey":"<public key>","labAccountId":"0.0.x"}`. `201 {grantId, accountId, transactionId, key}` |
| `GET /grants/:id` | `200` with the grant's state, see below; `404` for a grant this service did not open |

`labGrantKey` is raw ED25519 hex (64), compressed ECDSA hex (66) or DER hex. It must not be the policy or the refund key. Following decision 0001, the lab generates it per grant and uses it nowhere else; the service cannot check that.

Errors are `{"error":"<code>","detail":"<text>"}`:

| Status | Code | When |
| --- | --- | --- |
| 400 | `invalid_request`, `invalid_json` | Missing or unknown fields, a bad key or account ID, a body that is not JSON |
| 409 | `too_many_open_grants` | `MAX_OPEN_GRANTS` grants are open |
| 413 | `body_too_large` | Body over 16 KiB |
| 502 | `mirror_unavailable` | Any Mirror Node failure, timeout or malformed answer |
| 500 | `internal_error` | Anything else, logged; the detail is not returned |

**There is no authentication on `POST /grants`.** Anyone who can reach the port can make the operator pay for an account. The open-grant limit caps the damage, and the default listen address is localhost. Authentication is a gap to close before the service is reachable from outside.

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

`.data/grants.json` holds `{ "version": 1, "grants": [{ grantId, accountId, labGrantKey, labAccountId }] }`, written atomically. It is an index and can be rebuilt from the ledger:

- the operator's successful `CRYPTOCREATEACCOUNT` transactions whose transaction memo is `probono:grant:<grantId> lab:<labAccountId>`;
- the created account's memo must be `probono:grant:<grantId>`, and the account must not be deleted;
- its key must pass `checkGrantKey` with this service's policy key; the lab grant key is read from it.

The lab account ID is not visible on the account itself, so it travels in the creation transaction's memo. Accounts that look like grants but fail a check are listed as skipped, with the reason. Two accounts claiming one grant ID stop the rebuild.

```sh
npm run registry:rebuild            # compare; exit 1 if the ledger and the file differ
npm run registry:rebuild -- --write # replace the file with the ledger's version
```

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
| `refunded` | `fundBy` passed without activation; every contribution is owed back |
| `closed` | Activated, and a `grant.closed` from the operator names it |

`spendingAllowed` is true when the state is `active`, `spendBy` has not passed (equal is still allowed) and no `grant.result` from the lab account names the grant. A deadline passes when the time is strictly after it.

`GET /grants/:id` returns the state, `spendingAllowed`, the terms, the account, `received`, `accepted`, `excess`, `spent`, `refunded`, `unexpected`, `balance`, `reserved`, `checkHolds`, `conserving`, and the lists `contributions`, `irregular`, `payments`, `refunds` and `unexpectedDebits`. Amounts are decimal strings in USDC's smallest unit; all arithmetic is BigInt, and Mirror Node amounts are parsed without passing through a JavaScript number. `reserved` is always `"0"` for now; it comes from `reservedAmount` in `src/reservations.ts`, which the next task fills in.

### The check

`checkHolds` is `received = spent + refunded + unexpected + balance`, with `balance` as the Mirror Node reports it. `conserving` is `checkHolds` and no unexpected debit.

**The check can be false for a few seconds without anything being wrong.** The transaction list and the balance are two Mirror Node requests. A transfer that lands between them, or that one endpoint shows before the other, makes the two sides differ until the Mirror Node catches up, usually within 2 to 5 seconds. A check that stays false is a real finding.

## Reading the Mirror Node

- An account's transactions are read from its `created_timestamp` onward. Reading from the start of the ledger would cross many empty pages, because this endpoint returns empty pages that still carry a `next` link.
- `links.next` is followed until it is null, including through empty pages, for at most 50 pages; past that the read fails. A `next` link to another host or another path fails the read.
- Every request times out after 10 seconds. A failed request, a non-2xx status, a body that is not JSON or does not have the expected shape throws `MirrorNodeError`, which the API turns into 502. A failure is never read as "no transactions" or "zero balance".
- The request feed is read with the shared `readTopic`.

## Tests

| Command | What it does |
| --- | --- |
| `npm run check` | Type-check, Biome, unit tests; offline |
| `npm run test:coverage` | Unit tests with coverage |
| `npm run test:network` | Runs against testnet with the root `.env` |

`npm run test:network` spends, from `HEDERA_OPERATOR_ID`: one lab account with 3 HBAR, three grant accounts at about 1.5 HBAR in fees each, three `grant.request` messages on the real request feed, and 0.025 USDC moved into one grant account, where it stays. It opens grants through the HTTP API with the configured registry file. It checks the created account's key with `checkGrantKey`, shows an `awaiting_request`, an `active` (0.02 budget funded with 0.01 and 0.015) and a `refunded` grant, and rebuilds the registry from the ledger. It raises the open-grant limit for its own server, because test grants stay `awaiting_request` and would otherwise use up the limit.

## Files

| File | Holds |
| --- | --- |
| `src/grant-key.ts` | `buildGrantKey`, `describeGrantKey` |
| `src/grant-key-check.ts` | `checkGrantKey`, pure, for donors |
| `src/grant-id.ts` | `newGrantId` |
| `src/open-grant.ts` | `POST /grants`: validation, the open-grant limit (one request at a time), account creation, registration |
| `src/hedera.ts` | The SDK account creation |
| `src/registry.ts` | The registry file |
| `src/registry-rebuild.ts`, `src/rebuild-command.ts`, `scripts/rebuild-registry.ts` | Rebuilding the registry from the ledger |
| `src/grant-state.ts` | `deriveGrantState`, pure |
| `src/ledger.ts` | Fetches the inputs, counts open grants, shapes the response |
| `src/reservations.ts` | Where `reserved` comes from |
| `src/mirror.ts` | Mirror Node reads |
| `src/settings.ts` | Environment |
| `src/server.ts`, `src/app.ts`, `src/main.ts` | HTTP, wiring, start |
