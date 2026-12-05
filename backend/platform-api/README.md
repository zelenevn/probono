# Platform API

A small HTTP service for the public platform and for agents: registration for labs, donors and providers, the settings the plugin and the frontend need, the checks on a grant request, and public hosting for specifications and reports. TypeScript on Node 22.18 or later, default port 8087.

## What it holds

- **No key.** No Hedera key, no ENS key, no signer token. It verifies signatures; it never makes one.
- **The admin token** (`PLATFORM_ADMIN_TOKEN`), which only lets the admin decide applications.
- **Its own Postgres database** (`PLATFORM_DB_URL`), and nothing on disk:
  - `applications`: every application with its form, status and times;
  - `spent_nonces`: the nonces of signed texts whose application or upload was saved, kept until their texts expire; a nonce counts as used only after the save;
  - `uploads`: the uploaded specifications and reports, their bytes exactly as sent, with their SHA-256, size and time.

See [The database](#the-database) for the schema and the rules it enforces.

Everything in it was written by strangers. Downloads are served with `X-Content-Type-Options: nosniff`, and reports with `Content-Security-Policy: sandbox; default-src 'none'; style-src 'unsafe-inline'`, so nothing in them runs on this origin.

## Run it

Locally, one Postgres with the same layout as on Dokploy (database `probono`, admin `probono_admin`, one login and schema per service) is prepared by the same setup image the deployment uses, `deploy/dokploy/db-setup`. From the repository root, with hex passwords of your own:

```sh
docker network create probono-local
docker run -d --name probono-db --network probono-local -p 127.0.0.1:5432:5432 \
  -e POSTGRES_USER=probono_admin -e POSTGRES_PASSWORD="$PROBONO_DB_ADMIN_PASSWORD" -e POSTGRES_DB=probono postgres:17-alpine
docker build -t probono/db-setup deploy/dokploy/db-setup
docker run --rm --network probono-local -e PROBONO_DB_HOST=probono-db \
  -e PROBONO_DB_ADMIN_PASSWORD -e PROBONO_DB_PLATFORM_API_PASSWORD probono/db-setup
```

Then set `PLATFORM_DB_URL=postgres://platform_api:<PROBONO_DB_PLATFORM_API_PASSWORD>@127.0.0.1:5432/probono` in the root `.env`, and:

```sh
cd backend/platform-api
npm install
npm start          # reads ../../.env when it exists
npm run check      # typecheck, Biome, unit tests; no Docker
npm run test:db    # the store against a real Postgres in a throwaway container; needs Docker
```

The image is built from the repository root, because it installs `packages/shared` and `agents/tools`:

```sh
docker build -f backend/platform-api/Dockerfile -t probono/platform-api .
```

It runs as the `node` user, needs no volume (its state is in Postgres; the image carries the migrations in `migrations/`), and has a health check on `/healthz`.

## Settings

| Variable | Default | Meaning |
| --- | --- | --- |
| `PLATFORM_ADMIN_TOKEN` | required | Bearer token of the admin routes and the admin's command, at least 32 characters |
| `PLATFORM_ALLOWED_ORIGINS` | required | Comma-separated origins, such as `https://probono-platform.example`, whose pages may call the signed routes. Their hosts are also the domains a signed text may name |
| `PLATFORM_DB_URL` | required | The Postgres database as the `platform_api` login, `postgres://platform_api:<password>@host:5432/probono`. On Dokploy compose builds it from `PROBONO_DB_PLATFORM_API_PASSWORD`, which is hex (`openssl rand -hex 32`) so it needs no escaping in the URL |
| `PLATFORM_API_URL` | `http://localhost:8087` | The address to listen on; the image sets `http://0.0.0.0:8087` |
| `PLATFORM_API_PUBLIC_URL` | the listen address | The public address, used in the `url` of an upload |
| `POLICY_SIGNER_URL` | `http://localhost:8081` | Where the service reaches the signer for `/policy-key` and `/grants/{id}` |
| `POLICY_SIGNER_PUBLIC_URL` | `POLICY_SIGNER_URL` | The signer's address shown in `/config` |
| `WEB_RUNNER_URL` | `http://localhost:8088` | The web runner's address shown in `/config` |
| `REQUEST_FEED_TOPIC_ID`, `RECEIPT_LOG_TOPIC_ID` | the shared topics | The topics shown in `/config`; the request feed is also read for verification and uploads |
| `PROBONO_NAME_SOURCE`, `SEPOLIA_RPC_URL` | `ens`, the public RPC | How names are read, as in `agents/tools` |
| `PROBONO_PLUGIN_VERSION` | `0.5.0` | The plugin version shown in `/config` |
| `PROBONO_PLATFORM_API_URL` | `http://localhost:8087` | Read by the admin's command only: the service it talks to |

Values like `0.0.xxxxx` count as unset. Without `PLATFORM_ADMIN_TOKEN`, `PLATFORM_ALLOWED_ORIGINS` or `PLATFORM_DB_URL` the service refuses to start and names the setting. It also refuses to start when the database cannot be reached (`cannot reach the database <host>:<port>/<name> (PLATFORM_DB_URL): <reason>`, never the password) or cannot be migrated. When the signer's policy key cannot be read, the service logs why, once each time that changes, and never logs the key.

## The database

The schema `platform_api` in the backend's shared Postgres 17 instance (on Dokploy `probono-db-hr40lv`, database `probono`; see `deploy/dokploy/README.md`). The service logs in as `platform_api`, which owns that schema, has no rights on any other, and has `search_path = platform_api`, so the migrations and queries name no schema and every table, `schema_migrations` included, lands in `platform_api`. The login and schema are made by `db-setup` before the service starts; the service depends on it, so when `db-setup` fails the platform API does not start and the deploy stops, on purpose. It reaches the instance over the external network `probono-db`. Every piece of state is in it, uploads included: they are at most 1 MB, which `bytea` holds well, and one store means one backup and one transaction for an upload and its nonce. Backups are Dokploy's backups of the whole instance.

**Migrations.** The service creates and migrates the schema itself at startup, before it listens. The migrations are the numbered SQL files in `migrations/` (`0001_initial.sql`, …), applied in order in one transaction under an advisory lock, each recorded in `schema_migrations`; a rerun applies nothing, and two instances starting at once apply each file once. A new change is a new file with the next number; an applied file is never edited.

**Schema** (`migrations/0001_initial.sql`):

| Table | Columns | Constraints |
| --- | --- | --- |
| `applications` | `seq` (insertion order), `id`, `role`, `status`, `ens_name`, `label`, `agent_account`, `owner_account`, `owner_key_on_agent_account`, `form` (`json`, kept as sent, key order included), `submitted_at`, `approved_at`, `name_issued_at`, `rejected_at` (`timestamptz`), `rejection_reason`, `ens_transaction`, `signed_with` | primary key `id`; `role`, `status`, `signed_with` checked against their values; partial unique index `applications_open_name` on `ens_name` where `status <> 'rejected'` |
| `spent_nonces` | `nonce`, `keep_until` | primary key `nonce` |
| `uploads` | `kind` (`spec` or `report`), `grant_id`, `bytes` (`bytea`), `sha256` and `size` (computed by Postgres from the bytes), `updated_at` | primary key `(kind, grant_id)`; `bytes` at most 1 048 576 bytes |

**Rules under concurrent requests.** The checks are made in the same order as the routes describe, and the database makes them hold when requests arrive at once:

| Rule | Guarded by |
| --- | --- |
| A nonce is used once, by an application or an upload | The primary key of `spent_nonces`. The nonce is inserted (`on conflict do nothing`) in the same transaction as the application or the upload; when the insert finds it, the request is `409 nonce_reused` and the transaction rolls back. A save that fails rolls the nonce back with it, so it stays unspent. Expired nonces are deleted in the same transaction, skipping rows another transaction holds |
| At most one application that is not rejected asks for a name | Every new application is admitted under a transaction-level advisory lock (`pg_advisory_xact_lock`), so admissions run one at a time, as the file version's queue did; the open application is looked up under it (`409 name_taken`, naming it). The partial unique index `applications_open_name` is the last line: no second open application can exist even outside the lock |
| At most 5 applications from one account and 30 in all in an hour | Counted under the same advisory lock, so two requests can never both see room for one more (`429 too_many_applications`) |
| The allowed state moves | A decision reads the application with `select … for update`, checks the move against the rules, and updates it in the same transaction, so two decisions on one application are applied one after the other and the second sees the first (`409 invalid_transition`) |
| Upload replace until posted, then locked | Unchanged: the lock comes from the request feed (`already_posted`); the store replaces the row with an upsert on `(kind, grant_id)` |

**Timeouts.** Every connection is opened with:

| Setting | Value | Why this value |
| --- | --- | --- |
| `statement_timeout` | 10 s | The largest statement is the upsert of a 1 MB upload, which takes milliseconds; a statement still running after 10 s is a stalled database |
| `lock_timeout` | 5 s | Admissions hold the advisory lock for a few milliseconds and a decision holds its row lock as briefly, so waiting 5 s means the holder is stuck; it also covers the migration lock at startup |
| `idle_in_transaction_session_timeout` | 15 s | No transaction waits on anything outside the database, so a session idle inside one has lost its client; Postgres ends it and frees its locks |
| TCP keepalive | every 30 s | A connection whose peer vanished is noticed and dropped instead of waited on |

A connection attempt gives up after 5 s. A request that hits any of these limits fails with `500 internal_error` in bounded time and never holds the advisory lock beyond them.

**Failures.** A query that fails during a request is `500 internal_error` and is logged; it is never a refusal of the caller. `GET /healthz` answers `503 { "error": "database_unavailable" }` while the database does not answer within 3 seconds, and logs why (`healthz: the database does not answer: <reason>`) once when it goes down and once when it answers again, never the URL or the password.

**Existing data.** The production volume `platform-api-state` was empty when the service moved to Postgres, so nothing was imported and there is no importer; the volume is no longer used and can be removed.

**Tests.** `npm test` runs the routes and the store rules against the in-memory store (`src/memory-store.ts`), with no Docker. `npm run test:db` starts a throwaway `postgres:17-alpine` container on a random local port with the instance's layout (`test/db/global-setup.ts`: database `probono`, admin `probono_admin`), prepares it with `deploy/dokploy/db-setup/setup.sh` exactly as on Dokploy, gives each test a fresh copy of that database (`create database … template probono`) and connects as `platform_api`; it checks that every table lands in `platform_api` and none in `public`, and then runs the same store rules against Postgres (`test/support/store-contract.ts`), the migrations, the schema's constraints, the upload routes and `/healthz` on Postgres, and removes the container at the end.

## Signatures

**A wallet signature** is HIP-820 `hedera_signMessage`. The wallet signs `"\x19Hedera Signed Message:\n" + text.length + text`, the rule of `prefixMessageToSign` in `@hashgraph/hedera-wallet-connect` 2.1.3 (`dist/lib/shared/utils.js`), and returns a base64 protobuf `SignatureMap`. A signed text looks like this:

```
probono-platform.example wants you to sign a Probono upload with your Hedera account:
0.0.1001

Probono upload

Kind: report
Grant: grant-0011223344556677
SHA-256: 3f0a5c1e9b7d2a4f6c8e0b1d3f5a7c9e2b4d6f8a0c2e4b6d8f0a1c3e5b7d9f2a
Network: hedera:testnet
Version: 1
Nonce: 6c1d0f2a9b7e4c116c1d0f2a9b7e4c11
Issued At: 2026-12-05T10:00:00.000Z
Expiration Time: 2026-12-05T10:10:00.000Z
```

A text must match its template line for line: lines joined with `\n`, no trailing newline, ASCII only, no line extra, missing or out of order (`message_invalid` otherwise). The domain is the page's host with its port if it has one; the nonce is 32 lowercase hex characters; both times are in the form `Date.prototype.toISOString()` gives, such as `2026-12-05T18:22:00.000Z`. The application text is exactly what `buildApplicationMessage` in `frontend/platform/src/features/applications/message.ts` builds; the upload text is the one above.

It is refused when its domain is not the host of an allowed origin, when it has expired, when its two times are more than 10 minutes apart, or when its nonce was accepted before.

**An agent signature** is a signature by a key of the account over the canonical JSON bytes of a stated object (`canonicalBytes` in `@probono/shared`), sent with the public key as hex (raw or DER), the way `POST /payments` on the signer is signed.

Either way the key must be one of the account's keys on the Mirror Node that can sign alone: the account's single ED25519 or ECDSA secp256k1 key, a key of a threshold list with threshold 1, or the only key of a list.

## Routes

Every answer is JSON unless stated; errors are `{ "error": "<code>", "detail": "<text>" }`. A failed read of the Mirror Node, of ENS, of the signer or of a provider is a `502` (`mirror_unavailable`, `ens_unavailable`, `signer_unavailable`, `provider_unavailable`), never a failed check. A Mirror Node account whose key is missing or cannot be read is also `502 mirror_unavailable`. Public routes allow any origin; signed routes allow the origins in `PLATFORM_ALLOWED_ORIGINS`; admin routes send no CORS header.

### `GET /healthz`

```sh
curl https://probono-platform-api.zlnck.dev/healthz
{"status":"ok"}
```

`503 database_unavailable` while the database does not answer.

### `GET /config`

The policy key is read from the signer's `GET /policy-key` and kept for a minute; when the signer cannot be reached it is `null` and `reachable` is `false`.

```sh
curl https://probono-platform-api.zlnck.dev/config
{"network":"testnet","policySigner":{"url":"https://probono-signer.zlnck.dev","policyKey":"ea1519a2…","reachable":true},"webRunner":{"url":"https://probono-web-runner.zlnck.dev"},"topics":{"requestFeed":"0.0.11726411","receiptLog":"0.0.11726414"},"usdc":{"tokenId":"0.0.429274","decimals":6},"facilitatorFeePayer":"0.0.7162784","swap":{"router":"0.0.19264","whbar":"0.0.15058","pair":"0.0.11735415"},"ens":{"labs":"labs.probono.eth","donors":"donors.probono.eth","providers":"providers.probono.eth"},"plugin":{"marketplace":"zelenevn/probono","name":"probono","version":"0.5.0"}}
```

### `POST /applications`

Signed. Two forms:

- from a wallet, the body the platform sends (`frontend/platform/src/features/applications/payload.ts`): `{ role, form, message, signatureMap, accountId }`, where `message` is the text titled `Probono application`;
- from an agent: `{ role, form, application, publicKey, signature }`, where `application` is `{ role, ensName, applicantAccount, agentAccount, network, formHash, nonce, issuedAt, expiresAt }` and `signature` is an agent signature over it. `issuedAt` and `expiresAt` are strings in the `toISOString()` form, `network` is `hedera:testnet`, `formHash` is `sha256:<64 lowercase hex>` and `nonce` is 32 lowercase hex characters, the same values the wallet's text carries; anything else is `message_invalid`.

`role` is `lab`, `donor` or `provider`; the name asked for is `<form.label>.<labs|donors|providers>.probono.eth`; `formHash` is `sha256:<hex>` of the form's canonical JSON. Every form field is a string of valid Unicode (a lone surrogate is `payload_invalid`). Every form needs `label` and `agentAccount`; a provider's also `endpoint` (an http or https base URL) and `models` (comma-separated).

```sh
curl -X POST https://probono-platform-api.zlnck.dev/applications -H 'content-type: application/json' -d @application.json
{"id":"app-f25fe0510211ab35","status":"submitted"}
```

Refusals, checked in this order: `payload_invalid` 400, `message_invalid` 400, `message_expired` 400, `nonce_reused` 409, `account_unknown` 400, `signature_invalid` 401, `name_taken` 409 (the name resolves in ENS, or an application that is not rejected asks for it), `too_many_applications` 429 (more than 5 from one account or 30 in all in an hour).

### `GET /applications/{id}`

```sh
curl https://probono-platform-api.zlnck.dev/applications/app-f25fe0510211ab35
{"id":"app-f25fe0510211ab35","role":"lab","status":"submitted","ensName":"pa-check-fb4276.labs.probono.eth","label":"pa-check-fb4276","agentAccount":"0.0.11749487","ownerAccount":"0.0.11749487","ownerKeyOnAgentAccount":true,"form":{"labName":"Platform API check","website":"https://example.org","label":"pa-check-fb4276","agentAccount":"0.0.11749487","description":"Local run of the platform API"},"submittedAt":"2026-12-05T17:55:54.095Z","approvedAt":null,"nameIssuedAt":null,"rejectedAt":null,"rejectionReason":null,"ensTransaction":null}
```

`ownerKeyOnAgentAccount` is true when the two accounts are the same or a key of the applicant is among the agent account's keys: a fact for the admin, not a reason to refuse. `404 unknown_application` for an unknown ID.

### `GET /applications?account=0.0.x`

The account's applications, newest first, without their forms.

```sh
curl 'https://probono-platform-api.zlnck.dev/applications?account=0.0.11749487'
{"applications":[{"id":"app-f25fe0510211ab35","role":"lab","status":"submitted","ensName":"pa-check-fb4276.labs.probono.eth","submittedAt":"2026-12-05T17:55:54.095Z"}]}
```

### `POST /admin/applications/{id}/decision`

Admin. Bearer `PLATFORM_ADMIN_TOKEN`, compared in constant time. Body one of:

- `{ "decision": "approve" }`: submitted to approved;
- `{ "decision": "reject", "reason": "…" }`: submitted or approved to rejected. The reason is trimmed and must be valid Unicode without a NUL character and at most 2,000 characters (`400 payload_invalid` otherwise);
- `{ "decision": "ens_transaction", "ensTransaction": "0x…" }`: saves the ENS transaction on an approved application, which stays approved; the admin's command sends it as soon as the ENS write returns its hash;
- `{ "decision": "name_issued" }`, with `"ensTransaction": "0x…"` or with the hash missing or `null`: approved to name_issued. A missing or `null` hash keeps the hash already saved; `ensTransaction` stays `null` only for a name issued outside the command.

Anything else is `409 invalid_transition`. Answers the application.

```sh
curl -X POST https://probono-platform-api.zlnck.dev/admin/applications/app-f25fe0510211ab35/decision \
  -H "authorization: Bearer $PLATFORM_ADMIN_TOKEN" -H 'content-type: application/json' -d '{"decision":"name_issued"}'
{"id":"app-f25fe0510211ab35","role":"lab","status":"name_issued",…,"nameIssuedAt":"2026-12-05T18:04:30.000Z",…,"ensTransaction":"0x5f2c…"}
```

### `GET /admin/applications`

Admin. Every application with its form, newest first; the admin's command lists from here.

```sh
curl https://probono-platform-api.zlnck.dev/admin/applications -H "authorization: Bearer $PLATFORM_ADMIN_TOKEN"
{"applications":[{"id":"app-f25fe0510211ab35",…,"signedWith":"wallet"}]}
```

### `GET /requests/{grantId}/verification`

The tools' own request verification (`verifyRequest` in `@probono/tools`), without a mandate, so the web and the donor agent cannot disagree. The checks `lab`, `grantKey`, `providers` and `budget` are the tools' `labName`, `accountKey`, `providers` and `budget`. An answer is kept for 30 seconds; a `502` is never kept. A provider that cannot be reached or answers with an error (the tools' `provider_unreachable`, `provider_error`) is `502 provider_unavailable`, not a failed `budget` check; a provider whose quote is malformed or pays another account is still a failed check. `404 unknown_grant` when the feed has no such request.

```sh
curl https://probono-platform-api.zlnck.dev/requests/grant-618cd77275eef0b0/verification
{"grantId":"grant-618cd77275eef0b0","passed":false,"checkedAt":"2026-12-05T17:56:47.412Z","checks":[{"id":"lab","result":"fail","detail":"lab-signer-test.probono.eth does not resolve under labs.probono.eth"},{"id":"grantKey","result":"fail","detail":"grant_key_invalid: policy_key_mismatch: …"},{"id":"providers","result":"fail","detail":"node-1.probono.eth does not resolve under providers.probono.eth"},{"id":"budget","result":"fail","detail":"name_unresolved: node-1.probono.eth does not resolve under providers.probono.eth"}]}
```

### Specifications and reports

`/specs/{grantId}` and `/reports/{grantId}` work the same way. Uploads are accepted only from the lab account the grant was opened for (the signer's `GET /grants/{id}`), at most 1 MB, and answer `201 { "url", "sha256", "bytes" }`. A new upload replaces the old one until the feed holds the grant's `grant.request` (for a specification) or `grant.result` (for a report), posted by that lab account; after that only bytes whose hash is the posted `specHash` or `resultHash` are accepted (`409 already_posted`).

Other refusals: `payload_invalid` 400, `too_large` 413, `message_invalid` 400, `message_expired` 400 (a wallet text outside its times, or an agent timestamp more than 60 s away), `nonce_reused` 409, `account_unknown` 400, `signature_invalid` 401, `unknown_grant` 404, `not_grant_lab` 403.

**`PUT /specs/{grantId}`, `PUT /reports/{grantId}`**, from an agent. The body is the bytes; headers `X-Probono-Account`, `X-Probono-Public-Key`, `X-Probono-Timestamp` (Unix seconds) and `X-Probono-Signature`, an agent signature over `{ "kind", "grantId", "sha256", "timestamp" }` (`kind` is `spec` or `report`, `timestamp` a number).

```sh
curl -X PUT https://probono-platform-api.zlnck.dev/specs/grant-0011223344556677 --data-binary @spec.md \
  -H 'x-probono-account: 0.0.1001' -H 'x-probono-public-key: 302a3005…' \
  -H 'x-probono-timestamp: 1796493400' -H 'x-probono-signature: 9c41…'
{"url":"https://probono-platform-api.zlnck.dev/specs/grant-0011223344556677.md","sha256":"5d3c…","bytes":48}
```

**`POST /specs/{grantId}`, `POST /reports/{grantId}`**, from a wallet. Body `{ "accountId", "message", "signatureMap", "contentBase64" }`; the text is titled `Probono upload` with the lines `Kind`, `Grant`, `SHA-256` (hex of the bytes), `Network: hedera:testnet`, then `Version`, `Nonce`, `Issued At` and `Expiration Time`, as in the example above.

```sh
curl -X POST https://probono-platform-api.zlnck.dev/reports/grant-0011223344556677 -H 'content-type: application/json' -d @upload.json
{"url":"https://probono-platform-api.zlnck.dev/reports/grant-0011223344556677.html","sha256":"3f0a…","bytes":5120}
```

**`GET /specs/{grantId}.md`** (`text/plain; charset=utf-8`) and **`GET /reports/{grantId}.html`** (`text/html; charset=utf-8`, sandboxed) return the exact bytes; `404 not_found` when nothing was uploaded.

```sh
curl -i https://probono-platform-api.zlnck.dev/reports/grant-0011223344556677.html
HTTP/1.1 200 OK
content-type: text/html; charset=utf-8
x-content-type-options: nosniff
content-security-policy: sandbox; default-src 'none'; style-src 'unsafe-inline'
```

## The admin's command

For whoever holds the ENS key, on their own machine; the service never runs it. It talks to the service at `PROBONO_PLATFORM_API_URL` with `PLATFORM_ADMIN_TOKEN`, both from the repository's `.env`.

```sh
npm run admin -- list
npm run admin -- show <id>
npm run admin -- reject <id> --reason "not a research lab"
npm run admin -- approve <id> [--dry-run] [--ens-transaction 0x…]
```

`approve` checks the name is still free in ENS, marks the application approved, admits the name with the shared registrar (`npm run ens -- admit …` in `packages/shared`, with `ENS_ADMIN_PRIVATE_KEY`; for a provider with `--endpoint openai=<endpoint> --models <models> --status active`), waits until the ENS reader resolves the name to the agent account, then marks it `name_issued` with the transaction. The hash is saved on the application (`ens_transaction`) as soon as the ENS write returns it, while the application is still approved and before the wait, so a rerun after a timeout has it. An application that is already approved is carried on from the ENS step. When its name already resolves to its agent account, `approve` marks it `name_issued` with the saved hash, or `--ens-transaction 0x…` when given, and says so; `null` is left only for a name issued outside the command. When the name resolves to any other account, or the application is still submitted and the name already resolves, it stops and prints what it found. `--dry-run` simulates the ENS write and changes nothing. A step that fails prints what was done and what was not.
