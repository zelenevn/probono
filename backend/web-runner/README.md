# Web runner

The service that lets a lab signed in with a Hedera wallet open grants and make paid model calls from a browser. A lab's agent holds a key per grant on its own machine and signs each payment; a browser user has only the wallet, and a wallet prompt per model call is not usable. So for a lab on the web, this service makes and keeps the key of each grant opened through it, and runs the paid calls when the signed-in lab asks, with the same functions the lab agent runs (`@probono/tools`).

It does not post the request or the result: the wallet does, so both come from the lab's own account. It does not fund grants and holds no USDC.

TypeScript on Node 22.18 or later, no framework (`node:http`). Hedera testnet only. Default port 8088.

## What it holds

- **For each grant opened through it, the grant's lab key**, encrypted in its Postgres database (see [Grant key encryption](#grant-key-encryption)). That key can move only that grant's money, only with the policy signer's co-signature, and only to the providers and at the prices in the grant's plan: the grant account's key is `policy AND (lab OR refund)`, and the policy signer signs a payment only inside the published plan.
- **The signer's token for opening grants** (`POLICY_SIGNER_TOKEN`), as a setting.
- It never holds a user's account key. Sign-in proves the account with one wallet signature; the lab's account key stays in the wallet.

Its state is in PostgreSQL (`WEB_RUNNER_DB_URL`); the only folder it needs is a small one for the tools' call records until they are saved (`WEB_RUNNER_RECORDS_DIR`). In Dokploy that is the shared instance `probono-db-hr40lv`, database `probono`, reached over the external network `probono-db`. The login `web_runner` (password `PROBONO_DB_WEB_RUNNER_PASSWORD`) owns the schema `web_runner` and has `search_path = web_runner` set on the role, so the migrations and every query land in that schema with no schema name in the code. It needs no superuser right and no create right on `public`. The login and schema are made by the `db-setup` service of the compose file. The tables:

| Table | What |
| --- | --- |
| `grants` | The grants opened here: grant ID, grant account, lab account, lab name, creation transaction, time, the public key of the grant's lab key, and the lease of the call in progress |
| `pending_grants` | The grants being opened: recorded with their lab key before the signer is called, settled later if the signer's answer was lost |
| `grant_keys` | The lab key of each grant, pending or opened, encrypted: nonce, ciphertext and tag, by public key |
| `calls` | Every paid call of every grant: prompt, answer, amount, outcome, transaction, receipt state, and the hashes and receipt-log position the receipt check needs. `state` is `started` from just before the signer is asked until the call ends, then `kept`; `amount_basis` says whether the amount is `confirmed` (from the payment's outcome), `quoted` (the provider's quote, the payment's outcome being unknown or its record unreadable) or `unknown` |
| `call_admissions` | When each call of the last minute was admitted, for the limit of 30 a minute |
| `used_nonces` | The sign-in nonces accepted, until their text expires |
| `schema_migrations` | The migrations applied |

Sessions stay in memory: a restart signs everyone out. The used sign-in nonces are in the database, so a restart does not forget them.

The production volume of the file version was empty when this moved to Postgres, so there is nothing to import and no importer.

### Grant key encryption

Each lab key is encrypted with AES-256-GCM (`node:crypto`) under `WEB_RUNNER_KEY_ENCRYPTION_KEY`, 32 bytes written as 64 hex characters, with a random 12-byte nonce per row. The public key of the row is the additional authenticated data, so a ciphertext moved to another row does not decrypt; after decrypting, the runner checks the key's public key against the row. The database never holds a key in clear, and no key is written to a file: the runner makes the key in memory, encrypts it before the insert, and decrypts it in memory for each call.

**If `WEB_RUNNER_KEY_ENCRYPTION_KEY` is lost, the stored keys are useless**: no grant opened here can sign a payment again, and the money left in those grants can only go back through the signer's refund path. Keep the key somewhere safe outside the deployment. At start the runner decrypts the oldest stored key and refuses to start if it cannot, naming the setting, so a wrong key never runs and never mixes keys encrypted under two different keys. A row that still fails later fails its call with `500 internal_error`, and the log names the setting.

### How the rules hold with more than one copy

| Rule | Mechanism |
| --- | --- |
| At most 3 open or pending grants per account | Opening and listing grants run under a Postgres session advisory lock per lab account, held on one reserved connection for the whole operation; the count, the pending insert and the signer call happen under it. See [Account lock](#account-lock) |
| No lost key for an account that exists | The key and its pending record are written in one statement and committed before the signer is called. Promoting a pending grant to an opened one is one statement too. The key row stays when a pending record is given up |
| One call at a time per grant | A lease on the grant's row (`call_holder`, `call_held_until`), taken in a transaction that locks the row (`select … for update`) and released when the call ends. A lease left by a process that died frees itself after 15 minutes, longer than a call can take |
| 30 calls a minute per grant | In the same transaction under the same row lock: the admissions of the last minute are counted, and the call is admitted only below 30 |
| A sign-in nonce used once | The nonce is the primary key of `used_nonces`; the insert succeeds for one sign-in only (an expired row may be replaced) |
| Migrations once | A transaction-level advisory lock around the migrations; `schema_migrations` records each version |

### Account lock

- In one process, requests of the same account queue in memory, so they never each hold a connection while waiting.
- At most 4 account operations run at once in one process (`ACCOUNT_TASKS` in `src/pg-store.ts`), each on one reserved connection, so the account locks can never take more than 4 of the pool's 10 connections.
- The lock itself is `pg_try_advisory_lock`, tried every 100 ms; contention can only come from another copy of the service.
- A request waits at most 10 seconds in total for all three (`ACCOUNT_WAIT_MS`). Past that it is answered `503 account_busy`, and the browser can try again.
- If `pg_advisory_unlock` fails or reports the lock was not held, the runner logs it and closes that connection on the server (`pg_terminate_backend`), so the lock cannot outlive the request. A process that dies drops its connections, and with them its locks.

### Paid calls that never ended

Before a paid call is sent to the signer, the runner writes the call's row with `state` `started`: grant, call ID, provider, model, prompt and its request hash, the quoted amount, outcome `payment_unknown` and amount basis `quoted`. As soon as the signer's transaction is signed, its ID is added to the row. When the call ends, the row is replaced by the call as it ended. If the call ends with nothing signed (a refusal by the signer or the tools), the row is removed. If the process dies in between, the row stays: the call list and the report show it as `payment_unknown` at the quoted amount, whatever the grant's call lease says, and the report's total counts it.

A call that may be paid (`paid_but_no_answer`, `payment_unknown`) whose amount is not in the tools' error or record is kept at the quoted amount, with amount basis `quoted`. Never at 0.

The tools write a call record per paid call to a folder: `WEB_RUNNER_RECORDS_DIR`, mode 0700. It is the same folder at every start, by default `web-runner-records` in the system temporary folder; in Docker it is `/var/lib/web-runner/records` on the named volume `web-runner-records`.
- The runner reads the amount from a record when a paid call failed without saying it.
- It deletes the record only after the call is saved in the database.
- When the save fails, it keeps the record and logs, at error level, the grant, call ID, transaction, amount, outcome, request hash, response hash and the record's path, so the row can be rebuilt by hand.
- The folder is never deleted. At start and at shutdown, the runner logs the path of every record still in it.

`src/grant-call.ts` holds a copy of the tools' `payableProvider` (name resolved, provider active, endpoint present, same reason codes and texts), because `@probono/tools` does not export it. Exporting it from `@probono/tools` would remove the copy.

### Database timeouts

Every connection is opened with:
- `statement_timeout` 15 s;
- `lock_timeout` 5 s;
- `idle_in_transaction_session_timeout` 30 s;
- TCP keepalive after 30 s idle.

None of them can cut off a legitimate call:
- A paid call is never one statement or one transaction. Its rows are written by short separate statements.
- The account lock is taken with `pg_try_advisory_lock`, which never waits on a lock, and is held outside any transaction.
- The only transaction that locks rows (the call gate's `select … for update`) runs a few short statements.
- The migrations raise both limits to 120 s for their own transaction.



## Run it

```sh
cd packages/shared && npm install && npm run build
cd ../../agents/tools && npm install
cd ../../backend/web-runner && npm install
npm start
```

`npm start` reads the repo-root `.env` and listens on the host and port of `WEB_RUNNER_URL` (default `http://localhost:8088`). It needs a Postgres 17 database, for example:

```sh
docker run -d --name probono-db -e POSTGRES_PASSWORD=admin -e POSTGRES_DB=probono \
  -p 127.0.0.1:5432:5432 postgres:17-alpine
docker exec -i probono-db psql -U postgres -d probono <<'SQL'
create role web_runner login password 'web_runner' nosuperuser nocreatedb nocreaterole noinherit;
alter role web_runner set search_path = web_runner;
revoke create on schema public from public;
create schema web_runner authorization web_runner;
revoke all on schema web_runner from public;
SQL
```

## Environment

| Variable | Needed | Meaning |
| --- | --- | --- |
| `WEB_RUNNER_ALLOWED_ORIGINS` | yes | Browser origins allowed to use the session routes, comma-separated, like `https://platform.example,http://localhost:5173`. A sign-in text must name the host of one of them as its domain |
| `POLICY_SIGNER_TOKEN` | yes | The signer's bearer token for `POST /grants`, at least 32 characters |
| `PROBONO_POLICY_KEY` | yes | The policy public key as raw hex (64 or 66 characters), as the signer's `GET /policy-key` shows it. A grant account whose key does not hold it is refused, and payments are checked against it |
| `POLICY_SIGNER_URL` | no | Where the signer is, default `http://localhost:8081` |
| `WEB_RUNNER_URL` | no | Listen address, default `http://localhost:8088` |
| `RECEIPT_LOG_TOPIC_ID` | no | The receipt log the receipt check reads, default the shared log of `@probono/shared` |
| `PROBONO_NAME_SOURCE`, `SEPOLIA_RPC_URL`, `PROBONO_NAME_DIRECTORY` | no | Where names are read, as the tools read them: ENS on Sepolia by default; the stand-in directory only on scratch topics |
| `HEDERA_NETWORK` | no | If set, it must be `testnet` |
| `WEB_RUNNER_RECORDS_DIR` | no | Where the tools' call records wait until their call is saved, default `web-runner-records` in the system temporary folder; the image sets `/var/lib/web-runner/records`, a volume |
| `WEB_RUNNER_DB_URL` | yes | The Postgres login, like `postgres://web_runner:<PROBONO_DB_WEB_RUNNER_PASSWORD>@probono-db-hr40lv:5432/probono`; the login owns the schema `web_runner` and has it as `search_path`. The runner migrates it at start. Without it, or when the database cannot be reached, it refuses to start and says why |
| `WEB_RUNNER_KEY_ENCRYPTION_KEY` | yes | The key that encrypts the grant keys, 32 bytes as 64 hex characters: `openssl rand -hex 32`. Without it, or malformed, the runner refuses to start and names the setting. Losing it makes the stored keys useless |

## API

All answers are JSON unless stated. Errors are `{"error":"<code>","detail":"<text>"}`. `GET /healthz` allows any origin; every other route allows only `WEB_RUNNER_ALLOWED_ORIGINS` and answers their preflight. Every route but `/healthz` and `/session` needs `Authorization: Bearer <token>` from `POST /session`.

Every refused request (any 4xx or 5xx answer) is logged on standard error, one line each: `refused <method> <path> <status> <code> account <signed-in account or none>`. A 5xx also carries its detail (for `internal_error`, the underlying error), with control characters and line breaks turned into `?` and cut to 300 characters; the path is cleaned the same way and cut to 200. The call and report routes (`/grants/{grantId}/calls`, `/grants/{grantId}/report`) never log a detail, not even for `internal_error`, because it could hold the prompt or the answer; the call desk logs its own lines there, with the grant and transaction. The line never holds the body, the query string, the token or the prompt.

| Method and path | Answer |
| --- | --- |
| `GET /healthz` | `200 {"status":"ok"}`; `503 {"error":"database_unavailable",…}` while the database does not answer. The log says why once when the check starts failing (the driver's error, with the database URL and password removed) and once when it answers again |
| `POST /session` | Body `{accountId, message, signatureMap}`. `201 {token, accountId, expiresAt}` |
| `POST /quotes` | Body `{providerName, model}`. `200 {providerName, model, unitPrice, payTo, maxOutputTokens}` |
| `POST /grants` | Body `{labName}`. `201 {grantId, accountId, transactionId}` |
| `GET /grants` | `200 {grants: [{grantId, accountId, labName, transactionId, openedAt, status, signer}]}` |
| `POST /grants/{grantId}/calls` | Body `{providerName, model, prompt}`. `201 {callId, answer, amount, transactionId, receipt}` |
| `GET /grants/{grantId}/calls` | `200 {grantId, calls: [...]}`, oldest first |
| `GET /grants/{grantId}/report` | `200` HTML page, `text/html; charset=utf-8` |

Amounts and prices are strings in USDC's smallest unit (6 decimals): `"10000"` is 0.01 USDC.

### `POST /session`

The wallet signs a text with HIP-820 `hedera_signMessage`: the wallet prefixes it with `"\x19Hedera Signed Message:\n" + length` before signing, as `@hashgraph/hedera-wallet-connect` does. The text:

```text
probono-platform.example wants you to sign in to Probono with your Hedera account:
0.0.5005

Probono sign-in

Network: hedera:testnet
Version: 1
Nonce: b7c1d2e3f4a5b6c7d8e9f0a1b2c3d4e5
Issued At: 2026-12-05T17:54:29.500Z
Expiration Time: 2026-12-05T17:59:29.500Z
```

The text must be exactly this template, line by line and in this order: lines joined with `\n`, no trailing newline, ASCII only. `<domain>` is the page's host, with its port if it has one, and must be the host of an allowed origin; the nonce is 32 lowercase hex characters; both times are written as `Date.prototype.toISOString()` writes them, like `2026-12-05T18:22:00.000Z`. An extra, missing or reordered line is `message_invalid`.

```text
<domain> wants you to sign in to Probono with your Hedera account:
<accountId>

Probono sign-in

Network: hedera:testnet
Version: 1
Nonce: <nonce>
Issued At: <time>
Expiration Time: <time>
```
 `signatureMap` is the base64 protobuf `SignatureMap` the wallet returns. The signature must be by a key of the account that may sign alone: the account's ED25519 or ECDSA secp256k1 key, or one key of a key list with a threshold of one (or a list of one key).

```sh
curl -X POST https://probono-web-runner.zlnck.dev/session -H 'content-type: application/json' \
  -d '{"accountId":"0.0.5005","message":"<the text>","signatureMap":"<base64>"}'
# 201 {"token":"OrtSe2mjrqi70TWO4JrFth9Eqwyg3BM0MgCC0zgc0dw","accountId":"0.0.5005","expiresAt":"2026-12-05T19:54:29.500Z"}
```

The token is random, kept in memory, and lives 2 hours.

| Status | Code | When |
| --- | --- | --- |
| 400 | `payload_invalid` | The body has the wrong shape |
| 400 | `message_invalid` | The text does not match the template line by line (an extra, missing or reordered line, a trailing newline, non-ASCII, a nonce that is not 32 lowercase hex, a time not in `toISOString` form), names another account, or its domain is not allowed |
| 400 | `message_expired` | The text has expired, is issued more than a minute in the future, or its two times are more than 10 minutes apart |
| 409 | `nonce_reused` | The nonce was accepted before |
| 400 | `account_unknown` | The Mirror Node shows no such account |
| 401 | `signature_invalid` | No key of the account that may sign alone signed the prefixed text |
| 502 | `mirror_unavailable` | The Mirror Node could not be read |

### `POST /quotes`

The provider's live price for one call of a model, read as the tools read it: the name is resolved from ENS, the provider must be active, and the price is the provider's x402 quote for the tools' price probe (`maxOutputTokens` tokens at most), paid to the account the name resolves to. Paid calls use the same request shape, so a plan written with this price is the price the call pays.

```sh
curl -X POST https://probono-web-runner.zlnck.dev/quotes -H "authorization: Bearer $TOKEN" \
  -H 'content-type: application/json' -d '{"providerName":"gw.providers.probono.eth","model":"m-1"}'
# 200 {"providerName":"gw.providers.probono.eth","model":"m-1","unitPrice":"10000","payTo":"0.0.800","maxOutputTokens":256}
```

Refusals come from the tools with their own codes: `404 name_unresolved`, `409 provider_not_active`, `502 provider_unreachable`, `502 quote_invalid`, `502 resolver_failed`.

### `POST /grants`

Accepted when `labName` is under `labs.probono.eth`, resolves to the session's account, is not delisted, and the account has fewer than 3 open or pending grants here (open means awaiting a request, open or active at the signer). The runner makes the grant's key and saves it, encrypted, with a pending record before it calls the signer; then it opens the grant at the signer with its token and the session's account as the lab account, checks on the Mirror Node that the new account's key is `policy AND (lab OR refund)` with this key, and completes the record.

A key is never lost for an account that exists. If the signer refuses outright (a 4xx), the pending record and its key are removed. If the outcome is unknown (the signer could not be reached, or it answered but the Mirror Node check or a write failed), the record stays pending, counts toward the limit and is listed with `status: "pending"`. On the account's next request the runner settles it: it looks for the grant among the signer's `GET /grants` (a grant for this lab account whose account key holds the pending key) and completes it. A pending record the signer still does not show after 10 minutes is dropped, but only when the scan of the signer's grants was complete: if the account key of any grant there could not be read on the Mirror Node, the record is kept and the log says which grants were unread. A dropped record's encrypted key stays in the database.

```sh
curl -X POST https://probono-web-runner.zlnck.dev/grants -H "authorization: Bearer $TOKEN" \
  -H 'content-type: application/json' -d '{"labName":"amr-lab.labs.probono.eth"}'
# 201 {"grantId":"grant-0000000000000001","accountId":"0.0.9001","transactionId":"0.0.2-1796388464-000000001"}
```

| Status | Code | When |
| --- | --- | --- |
| 400 | `payload_invalid` | The body is not `{labName}` |
| 400 | `name_not_a_lab` | The name is not under `labs.probono.eth` |
| 404 | `name_unresolved` | The name does not resolve |
| 403 | `name_not_yours` | The name resolves to another account |
| 403 | `lab_delisted` | The name's status is `delisted` (the runner's own check, or the signer's, code unchanged) |
| 403, 400 | `lab_name_mismatch`, `lab_name_invalid` | The signer refused the lab name; its status and code are passed on unchanged |
| 429 | `too_many_open_grants` | The account has 3 open or pending grants here, or the signer's limit of open grants is reached |
| 429 | `too_many_open_grants_for_lab`, `too_many_grants_for_lab_today` | The signer's per-lab limits; its code is passed on unchanged |
| 502 | `resolver_failed`, `signer_unreachable`, `mirror_error` | ENS, the signer or the Mirror Node could not be read by the runner |
| 502 | `ens_unavailable`, `mirror_unavailable` | The signer could not read ENS or the Mirror Node |
| 502 | `names_not_from_ens`, `lab_key_not_on_account` | The signer refused for a reason in the deployment's settings, not the lab's: it does not read names from ENS, or the runner's grant-key setup does not match what the signer expects |
| 502 | `signer_token_rejected` | The signer refused the web runner's own token: `POLICY_SIGNER_TOKEN` in the runner's configuration is wrong |
| 502 | `signer_error` | Any other refusal or failure of the signer, including a 4xx that can only mean the runner's request was wrong |
| 503 | `account_busy` | Another request for the same account (here or in another copy of the service) did not finish within 10 seconds; also on `GET /grants`. Try again |

### `GET /grants`

```sh
curl https://probono-web-runner.zlnck.dev/grants -H "authorization: Bearer $TOKEN"
# 200 {"grants":[{"grantId":"grant-0000000000000001","accountId":"0.0.9001","labName":"amr-lab.labs.probono.eth",
#   "transactionId":"0.0.2-1796388464-000000001","openedAt":"2026-12-05T17:54:44.491Z",
#   "signer":{"state":"active","budget":"100000","accepted":"100000","spent":"0","fundBy":1796400000,"spendBy":1796500000}}]}
```

`status` is `open` or `pending`. `signer` is the signer's `GET /grants/{id}` for an open grant, null for a pending one; `budget`, `fundBy` and `spendBy` are null until the request is on the feed. A pending grant has `grantId` and `accountId` null until the signer's answer is known, and `transactionId` is null for a grant settled from the signer's list. Open grants first, oldest first.

### `POST /grants/{grantId}/calls`

Only for the account that opened the grant. `prompt` is at most 16,000 characters. One grant-funded call, exactly as the lab agent's `paid_call` runs it (`grantCall` of `@probono/tools`): the provider's quote, the signer's decision, the byte checks of the signer's transaction, the counter-signature with the grant's key, the gateway, then the receipt check against the receipt log. The most a call may cost is what is left of the grant's budget; a grant with no terms or no budget left is refused before anything is quoted or paid, and the signer holds each payment to the plan's price.

```sh
curl -X POST https://probono-web-runner.zlnck.dev/grants/grant-0000000000000001/calls \
  -H "authorization: Bearer $TOKEN" -H 'content-type: application/json' \
  -d '{"providerName":"gw.providers.probono.eth","model":"m-1","prompt":"Name the only even prime."}'
# 201 {"callId":"call-20e2ceb060bc942f","answer":"Two is the only even prime number.","amount":"10000",
#   "transactionId":"0.0.7162784-1796493278-801607583","receipt":{"status":"missing","sequenceNumber":null,"mismatches":[]}}
```

`receipt.status` is `matched`, `mismatched` (`mismatches` names the fields), `missing` (the provider has not posted it yet; it is checked again when the calls are read), `unreadable`, or `unchecked` (the check failed; `reason` and `detail` say why, for example `mirror_error`, and the failure is logged).

A refusal by the signer or the tools comes back with its own reason code, unchanged: a signer refusal is `403` with the signer's code (`not_in_plan`, `over_budget`, `amount_above_unit_price`, …); a tools refusal keeps the tools' code (`404 name_unresolved`, `409 provider_not_active`, `422 over_max_amount`, `502 provider_unreachable`, `502 paid_but_no_answer`, …). A call whose payment was signed but that did not end with an answer is kept in the call list with its transaction: `outcome` is `paid_but_no_answer` (paid, at the quoted amount), `payment_unknown` (the Mirror Node could not say whether it was paid; kept at the quoted amount) or the tools' reason with amount `0` (certainly not paid). The report's total counts the amounts as kept. If the call log cannot be written after a payment, the answer still comes back with a `notice` saying it was not saved, a refusal comes back unchanged, and the write error is logged.

| Status | Code | When |
| --- | --- | --- |
| 403 | `not_your_grant` | Another account opened this grant |
| 404 | `unknown_grant` | No grant with this ID was opened here |
| 400 | `payload_invalid` | The body is not `{providerName, model, prompt}`, or the prompt is empty or too long |
| 409 | `grant_has_no_terms` | The grant's request is not on the feed yet, so it has no budget |
| 409 | `budget_spent` | The grant has spent its whole budget |
| 409 | `call_in_progress` | The grant is already making a call: one at a time per grant |
| 429 | `too_many_calls` | 30 calls in the last minute for this grant |

### `GET /grants/{grantId}/calls`

Only for the account that opened the grant. Every call, oldest first, with its prompt, answer, amount, transaction, outcome and receipt state.

```sh
curl https://probono-web-runner.zlnck.dev/grants/grant-0000000000000001/calls -H "authorization: Bearer $TOKEN"
# 200 {"grantId":"grant-0000000000000001","calls":[{"callId":"call-20e2ceb060bc942f","providerName":"gw.providers.probono.eth",
#   "model":"m-1","prompt":"Name the only even prime.","answer":"Two is the only even prime number.","amount":"10000",
#   "transactionId":"0.0.7162784-1796493278-801607583","outcome":"answered",
#   "receipt":{"status":"missing","sequenceNumber":null,"mismatches":[]},"createdAt":"2026-12-05T17:54:44.620Z"}]}
```

### `GET /grants/{grantId}/report`

Only for the account that opened the grant. One self-contained HTML page (inline style, no script, no outside resource) listing the grant's calls with their prompts, answers, payments as HashScan links and receipt states, and the totals. The same calls give the same bytes. Everything that came from a model or a user is escaped. It is served with `Content-Security-Policy: sandbox; default-src 'none'; style-src 'unsafe-inline'` and `X-Content-Type-Options: nosniff`.

```sh
curl https://probono-web-runner.zlnck.dev/grants/grant-0000000000000001/report -H "authorization: Bearer $TOKEN"
# 200 <!DOCTYPE html> … <title>Probono grant report: grant-0000000000000001</title> …
```

The browser uploads this page to the platform API and posts its hash in the result.

## Tests

```sh
npm run check
npm run test:db
```

`npm run check` needs no Docker: the unit tests run the desks against in-memory stores (`test/support/memory-stores.ts`) with the same rules. `npm run test:db` starts a throwaway `postgres:17-alpine` container (label `probono.test=web-runner-db`), gives each test a database prepared like production the way `db-setup` does it (`deploy/dokploy/db-setup/setup.sh` of the platform API branch): a login of its own with `nosuperuser nocreatedb nocreaterole noinherit` that owns the schema `web_runner` and has it as `search_path`, `create` on `public` revoked from everyone, and every right on `web_runner` revoked from everyone else, connects as that login, and removes the container at the end. It covers the migrations from empty and run again (also by two copies at once), every rule above with concurrent attempts from two copies of the store, the encryption round trip, a wrong encryption key refused, no key in clear in any table, pending grants settled after a restart, `/healthz`'s database check, a started call that never ended shown after a restart, the account lock released after a failing task or a failed unlock, `account_busy` when another copy holds an account too long, a pool that stays usable under many concurrent account requests, the connection timeouts, and that every table, `schema_migrations` included, is in `web_runner`. The advisory locks and `pg_terminate_backend` work for that login: a role may signal backends of its own role, and the account lock only ever closes its own connection.

Unit tests fake the signer, the gateway, ENS and the Mirror Node. The paid-call tests run the real `grantCall` of `@probono/tools` against a fake gateway and a fake signer that signs a real transfer with a test policy key. Wallet signatures are made in the tests with ED25519 and ECDSA keys through the wallet's prefix rule. `npm run test:network` has no suite yet.

## Docker

```sh
docker build -f backend/web-runner/Dockerfile -t web-runner .
```

Built from the repository root (it copies `packages/shared` and `agents/tools`), runs as the `node` user, keeps its state in Postgres, keeps the tools' call records in the volume `/var/lib/web-runner/records` until they are saved, and checks `/healthz`.
