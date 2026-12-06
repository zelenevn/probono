# Platform API

A small HTTP service for the public platform and for agents: registration for labs, donors and providers, the settings the plugin and the frontend need, the checks on a grant request, and public hosting for specifications and reports. TypeScript on Node 22.18 or later, default port 8087.

## What it holds

- **No key.** No Hedera key, no ENS key, no signer token. It verifies signatures; it never makes one.
- **The admin token** (`PLATFORM_ADMIN_TOKEN`), which only lets the admin decide applications.
- **A folder of files** under `PLATFORM_STATE_DIR`, each written atomically (a temporary file, then a rename):
  - `applications.json`: every application with its form, status and times;
  - `pairings.json`: every pairing of an agent key with the account a wallet made for it; a pairing that never got an account is dropped a day after it expired, one with an account 30 days after the account was set;
  - `nonces.json`: the nonces of signed texts whose application or upload was saved, kept until their texts expire; a nonce counts as used only after the save;
  - `specs/<grantId>.md` and `reports/<grantId>.html`: the uploaded bytes, exactly as sent.

Everything in it was written by strangers. Downloads are served with `X-Content-Type-Options: nosniff`, and reports with `Content-Security-Policy: sandbox; default-src 'none'; style-src 'unsafe-inline'`, so nothing in them runs on this origin.

## Run it

```sh
cd backend/platform-api
npm install
npm start          # reads ../../.env when it exists
npm run check      # typecheck, Biome, unit tests
```

The image is built from the repository root, because it installs `packages/shared` and `agents/tools`:

```sh
docker build -f backend/platform-api/Dockerfile -t probono/platform-api .
```

It runs as the `node` user, keeps its state in the volume `/var/lib/platform-api`, and has a health check on `/healthz`.

## Settings

| Variable | Default | Meaning |
| --- | --- | --- |
| `PLATFORM_ADMIN_TOKEN` | required | Bearer token of the admin routes and the admin's command, at least 32 characters |
| `PLATFORM_AUTO_APPROVE` | off | Demo only. `1` or `true`: every saved application is approved and its name issued, in process (see [Demo auto-approve](#demo-auto-approve)). Needs `ENS_ADMIN_PRIVATE_KEY` |
| `PLATFORM_ALLOWED_ORIGINS` | required | Comma-separated origins, such as `https://probono-platform.example`, whose pages may call the signed routes. Their hosts are also the domains a signed text may name |
| `PLATFORM_API_URL` | `http://localhost:8087` | The address to listen on; the image sets `http://0.0.0.0:8087` |
| `PLATFORM_API_PUBLIC_URL` | the listen address | The public address, used in the `url` of an upload |
| `PLATFORM_STATE_DIR` | `.data` in this folder | The state folder; the image sets `/var/lib/platform-api` |
| `POLICY_SIGNER_URL` | `http://localhost:8081` | Where the service reaches the signer for `/policy-key` and `/grants/{id}` |
| `POLICY_SIGNER_PUBLIC_URL` | `POLICY_SIGNER_URL` | The signer's address shown in `/config` |
| `WEB_RUNNER_URL` | `http://localhost:8088` | The web runner's address shown in `/config` |
| `PLATFORM_FRONTEND_URL` | `https://platform.probono-lab.app` | The platform's address; a new pairing's `url` is `<address>/connect/<code>` |
| `REQUEST_FEED_TOPIC_ID`, `RECEIPT_LOG_TOPIC_ID` | the shared topics | The topics shown in `/config`; the request feed is also read for verification and uploads |
| `PROBONO_NAME_SOURCE`, `SEPOLIA_RPC_URL` | `ens`, the public RPC | How names are read, as in `agents/tools` |
| `PROBONO_PLUGIN_VERSION` | `0.6.0` | The plugin version shown in `/config` |
| `PROBONO_PLATFORM_API_URL` | `http://localhost:8087` | Read by the admin's command only: the service it talks to |

Values like `0.0.xxxxx` count as unset. Without `PLATFORM_ADMIN_TOKEN` or `PLATFORM_ALLOWED_ORIGINS` the service refuses to start and names the setting. When the signer's policy key cannot be read, the service logs why, once each time that changes, and never logs the key.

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
- `{ "decision": "reject", "reason": "…" }`: submitted or approved to rejected;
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

### Pairings

Pairing gives an agent an account without a private key leaving the wallet or the agent's machine. The agent makes its own ED25519 key and opens a pairing; the user opens its link on the platform, and the wallet signs one transaction that creates an account whose key is 1 of 2 over the agent's key and the wallet's key, and funds it. The page then posts the account here, and later the application for the agent's name. The agent reads the pairing until it has its account and its name.

The service stores no key and no secret for a pairing. The code is the only thing that lets anyone attach an account to it, and only for 15 minutes. All four routes allow any origin.

A pairing:

```json
{"code":"7F3K-Q2XM","role":"donor","agentPublicKey":"<64 hex, raw ED25519>","fingerprint":"a1b2-c3d4-e5f6-0718","status":"waiting","accountId":null,"ownerAccount":null,"applicationId":null,"ensName":null,"createdAt":"2026-12-06T10:00:00.000Z","expiresAt":"2026-12-06T10:15:00.000Z"}
```

- `code`: eight characters from `23456789ABCDEFGHJKLMNPQRSTUVWXYZ`, as two groups of four with a hyphen. Every route takes it with or without the hyphen, in either case.
- `fingerprint`: the first 16 hex characters of the SHA-256 of the raw public key bytes, in four groups of four. The terminal and the page both show it, so the user can compare.
- `role`: `lab`, `donor`, `provider` or `buyer`.
- `status`: `waiting`, then `account_created`, then `applied`, then `name_issued`. A pairing still `waiting` 15 minutes after it was made reads `expired`. Once it has an account it no longer expires and can be read for 30 days.

**`POST /pairings`**, from the agent: `{ "role", "agentPublicKey" }`. Answers `201` with the pairing and its `url`. At most 60 new pairings an hour in all, then `429 too_many_pairings`; `400 payload_invalid` for a bad role or key.

```sh
curl -X POST https://probono-platform-api.zlnck.dev/pairings -H 'content-type: application/json' \
  -d '{"role":"donor","agentPublicKey":"<64 hex>"}'
{"code":"7F3K-Q2XM","role":"donor",…,"status":"waiting",…,"url":"https://platform.probono-lab.app/connect/7F3K-Q2XM"}
```

**`GET /pairings/{code}`**: the pairing, or `404 pairing_unknown`. When the pairing has an application, `status` and `ensName` are read from the application store each time: the pairing reads `name_issued`, with the name, as soon as the application does. While the application is submitted, approved or rejected the pairing reads `applied`; the agent reads `GET /applications/{applicationId}` to learn of a rejection and its reason.

**`POST /pairings/{code}/account`**, from the page: `{ "accountId" }`. The service checks on the Mirror Node, and refuses with `400 account_mismatch` and a detail naming the failed check, unless all of these hold:

- the account exists and is not deleted;
- its key is a threshold key of exactly two simple keys with threshold 1, and one of the two is `agentPublicKey`;
- the other key is the key of the account that paid for the account's creation (the payer of the successful `CRYPTOCREATEACCOUNT` at the account's `created_timestamp`). That payer becomes `ownerAccount`.

A Mirror Node lags the network by a few seconds, so when it does not show the account yet the service asks again, up to five times two seconds apart, before refusing. Then the pairing is `account_created`. `409 pairing_state` if the pairing already has another account; `410 pairing_expired` if it expired; `404 pairing_unknown`; `502 mirror_unavailable` when the Mirror Node fails. The first valid account wins; a second call with the same account answers `200` with the pairing unchanged.

**`POST /pairings/{code}/application`**, from the page: `{ "applicationId" }`. Accepted when that application exists, its agent account is the pairing's account and its applicant is the pairing's owner (`400 application_mismatch` otherwise). Then the pairing is `applied`. `409 pairing_state` when the pairing has no account yet or already has its name; `410 pairing_expired`; `404 pairing_unknown`. After a rejection the page may post a new application, which replaces the old one; posting the same application again answers `200` unchanged.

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

## Demo auto-approve

For demos only. With `PLATFORM_AUTO_APPROVE=1` the service runs the admin's `approve` flow itself, right after it saves each lab, donor or provider application: approved, the name admitted in ENS with `ENS_ADMIN_PRIVATE_KEY`, then `name_issued` once the name resolves to the agent account. Applications are approved one at a time so ENS writes do not overlap. On start it also picks up every application still `submitted` or `approved`. `POST /applications` still answers `201` with `status: submitted`; poll `GET /applications/{id}` to watch it move. A step that fails is logged with what was and was not done, and the application stays where it stopped; the admin's command can finish it. With this on, the service holds the ENS key, so leave it off outside demos.
