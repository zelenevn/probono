# Policy signer

The service that holds the policy key and the refund key. It opens grant accounts, works out from the public ledger alone what state each grant is in, and decides whether one payment from a grant may happen; if so it builds the transfer and signs it with the policy key. When a grant ends it gives back, on its own, every unit of USDC that was not spent, and posts `grant.closed`. There is no smart contract: `POST /payments` is the spending limit.

Nothing here treats the service's memory or its own storage as the truth about money. Every answer about a grant is computed from the Mirror Node and the request feed on each request. What the service keeps in its Postgres database, the grant registry and the nonces of signed openings, is an index and a replay guard: the registry can be rebuilt from the ledger, and a nonce matters for five minutes. The one thing held in memory, the open reservations, is rebuilt from the receipt log at startup. See "Storage".

TypeScript on Node 22.18 or later, no framework (`node:http`). Hedera testnet only.

## Run it

```sh
cd packages/shared && npm install && npm run build
cd ../../backend/policy-signer && npm install
docker run -d --name probono-db -p 127.0.0.1:5434:5432 \
  -e POSTGRES_USER=postgres -e POSTGRES_PASSWORD=postgres -e POSTGRES_DB=probono \
  postgres:17-alpine
docker exec probono-db psql -U postgres -d probono -c "
  REVOKE CREATE ON SCHEMA public FROM PUBLIC;
  CREATE ROLE policy_signer LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT PASSWORD 'policy_signer';
  CREATE SCHEMA policy_signer AUTHORIZATION policy_signer;
  REVOKE ALL ON SCHEMA policy_signer FROM PUBLIC;
  ALTER ROLE policy_signer SET search_path = policy_signer;"
npm start
```

The signer needs its own login and schema in a Postgres database (17 is what Dokploy runs), named by `POLICY_SIGNER_DB_URL`. The lines above prepare them the way Dokploy's `db-setup` does: a login `policy_signer` (no superuser, no createdb, no createrole, no inherit) owning the schema `policy_signer`, which grants nothing to `PUBLIC`, with `search_path = policy_signer` on the role, and no `CREATE` on `public` for anyone; they match the root `.env.example`. `npm start` reads the repo-root `.env` and listens on the host and port of `POLICY_SIGNER_URL` (default `http://localhost:8081`). With the default it accepts connections from this machine only.

## Environment

| Variable | Needed | Meaning |
| --- | --- | --- |
| `HEDERA_OPERATOR_ID`, `HEDERA_OPERATOR_KEY` | yes | Pays for account creation; its account is also the one whose debits count as refunds and whose `grant.closed` counts. DER hex, or raw hex whose type is read from the Mirror Node |
| `POLICY_KEY` | yes | Policy private key, DER hex |
| `REFUND_KEY` | yes | Refund private key, DER hex, different from the policy key |
| `POLICY_SIGNER_TOKEN` | yes, new | Bearer token for `POST /grants`, at least 32 characters |
| `POLICY_SIGNER_URL` | no | Listen address, default `http://localhost:8081` |
| `POLICY_SIGNER_DB_URL` | yes, new | The Postgres database, `postgres://user:password@host:port/database` (or `postgresql://`). Unset, not a URL, or another scheme: the service refuses to start and names the setting, never the value. A database it cannot reach at startup refuses to start too, naming the setting, the host, port and database, but not the user or password. See "Storage" |
| `GRANT_REGISTRY_PATH` | no | The old registry file, default `backend/policy-signer/.data/grants.json` (git-ignored). Read once, at startup, into an empty database, then never again; see "Importing the old registry file" |
| `MAX_OPEN_GRANTS` | no | Most grants that may count as open at once, default 50 |
| `MAX_OPEN_GRANTS_PER_LAB` | no | Most grants one lab account may have open at once, on both paths of `POST /grants`, default 3 |
| `MAX_GRANTS_PER_LAB_PER_DAY` | no | Most grants one lab account may open in any 24 hours, on both paths of `POST /grants`, default 10 |
| `PROBONO_NAME_SOURCE` | no, new | Where provider names are read: `ens` (default) or `file`, see "Resolving the provider's name". Any other value refuses to start |
| `SEPOLIA_RPC_URL` | no, new | The Sepolia RPC that ENS names are read through, `http` or `https`. Unset: `https://ethereum-sepolia-rpc.publicnode.com`. Only this RPC is used. The startup line says "the configured RPC" and shows no part of the URL, which can carry an API key |
| `PROVIDER_DIRECTORY_PATH` | with `file` | The stand-in provider directory. Needed with `PROBONO_NAME_SOURCE=file`; set while names come from ENS, it refuses to start |
| `PER_CALL_CAP_USDC` | no, new | Most one payment may move, in whole USDC with at most 6 decimals (`1.00` is 1,000,000 units). Unset: no cap beyond the plan's unit price. Zero, negative or more than 6 decimals: the service refuses to start |
| `CLOSING_INTERVAL_SECONDS` | no, new | How often the closing job looks at every grant, whole seconds, default 30, from 1 to 3,600 |
| `CLOSING_STARTUP_DELAY_SECONDS` | no, new | How long after startup the closing job first runs, whole seconds, default and minimum 136; a smaller value refuses to start, see "After a restart" under "Returning money" |
| `HEDERA_NETWORK`, `HEDERA_MIRROR_URL`, `HEDERA_USDC_TOKEN_ID` | no | Optional; if set they must equal testnet and the `@probono/shared` config, or the service refuses to start. The `0.0.xxxxx` placeholders count as unset |
| `REQUEST_FEED_TOPIC_ID`, `RECEIPT_LOG_TOPIC_ID` | no | The request feed and the receipt log. Unset (or a `0.0.xxxxx` placeholder): the topics of the `@probono/shared` config. Set: these topics instead, as the tools read them, so a local stack can run on scratch topics ([`deploy/local`](../../deploy/local/README.md)). A value that is not a topic ID refuses to start. The startup line names both topics |

The network, Mirror Node, USDC token and facilitator fee payer come from `@probono/shared`, and so do the request feed and the receipt log unless the two variables above name others. Error messages never contain a key or the token.

## API

| Method and path | Answer |
| --- | --- |
| `GET /healthz` | `200 {"status":"ok"}` while the database answers `SELECT 1` within 5 seconds; otherwise `503 {"error":"database_unavailable"}` |
| `GET /policy-key` | `200 {"type":"ED25519","key":"<raw public key hex>"}` |
| `POST /grants` | Needs `Content-Type: application/json` and either `Authorization: Bearer <POLICY_SIGNER_TOKEN>` with body `{"labGrantKey":"<public key>","labAccountId":"0.0.x"}`, or no `Authorization` header, the lab's signature in `X-Probono-Lab-Key` and `X-Probono-Lab-Signature`, and body `{"labGrantKey","labAccountId","labName","requestedAt","nonce"}` (see "Who may open a grant"). `201 {grantId, accountId, transactionId, key}` |
| `GET /grants?limit=&after=` | `200 {grants, next}`: the registry as a list, see "Listing the grants" |
| `GET /grants/:id` | `200` with the grant's state, see below; `404` for a grant this service did not open |
| `POST /payments` | Needs `Content-Type: application/json` and the lab's signature in `X-Probono-Signature`. `200` with a decision, see "Payments" |

`labGrantKey` is raw ED25519 hex (64), compressed ECDSA hex (66) or DER hex. It must not be the policy or the refund key. Following decision 0001, the lab generates it per grant and uses it nowhere else; the service cannot check that.

Errors are `{"error":"<code>","detail":"<text>"}`:

| Status | Code | When |
| --- | --- | --- |
| 400 | `invalid_request`, `invalid_json` | Missing or unknown fields, a bad key or account ID, a body that is not JSON |
| 400 | `invalid_query` | `GET /grants` with a `limit` that is not a whole number from 1 to 50, an `after` that is not a grant ID, or an `after` that names no grant in the registry |
| 400 | `stale_request` | `POST /payments`, or a signed `POST /grants`, whose `requestedAt` is more than 60 seconds from the signer's clock |
| 400 | `lab_name_invalid` | A signed `POST /grants` whose `labName` is not `<label>.labs.probono.eth` |
| 401 | `signature_invalid` | A signed `POST /grants` whose signature does not verify over the body |
| 403 | `names_not_from_ens` | A signed `POST /grants` to a signer that reads names from the stand-in file |
| 403 | `lab_name_mismatch` | A signed `POST /grants` whose `labName` does not resolve in ENS to `labAccountId` |
| 403 | `lab_delisted` | A signed `POST /grants` for a lab whose ENS `status` is `delisted` |
| 403 | `lab_key_not_on_account` | A signed `POST /grants` whose key is not a key of `labAccountId` that may sign alone |
| 409 | `nonce_reused` | A signed `POST /grants` whose `nonce` was seen in the last 5 minutes |
| 429 | `too_many_grants_for_lab_today` | `labAccountId` already opened `MAX_GRANTS_PER_LAB_PER_DAY` grants whose accounts were created in the last 24 hours, on either path |
| 409 | `too_many_open_grants_for_lab` | `labAccountId` already has `MAX_OPEN_GRANTS_PER_LAB` grants that count as open, on either path |
| 502 | `ens_unavailable` | A signed `POST /grants` for which ENS could not be read |
| 401 | `unauthorized` | `POST /grants` with neither a bearer token nor both lab signature headers, with a wrong token, or with a lab key header that is not a public key; `POST /payments` without a valid signature by the grant's lab key, or for a grant this service did not open (the same answer, so it does not reveal whether the grant exists) |
| 404 | `unknown_grant` | `GET /grants/:id` for a grant this service did not open |
| 404 | `not_found` | Any other path |
| 405 | `method_not_allowed` | A method a path does not serve, such as `DELETE /grants` or `POST /policy-key` |
| 409 | `too_many_open_grants` | `MAX_OPEN_GRANTS` grants count as open, see below |
| 409 | `request_id_reused` | `POST /payments` with a `requestId` already used for this grant with a different body |
| 413 | `body_too_large` | Body over 16 KiB |
| 429 | `too_many_requests` | `POST /payments` for a grant that already had 120 decisions in the last 60 seconds, see "The rate limit" |
| 415 | `unsupported_media_type` | `POST /grants` or `POST /payments` with a content type other than `application/json` |
| 502 | `mirror_unavailable` | Any Mirror Node failure, timeout or malformed answer |
| 502 | `grant_not_registered` | `POST /grants` created the grant account on the ledger but could not register it after 3 attempts. The body also carries `grantId`, `accountId` and `transactionId`, so the lab knows the grant exists; see "When registration fails" |
| 503 | `opening_busy` | `POST /grants` waited 60 seconds for the opening turn (another opening held it, in this process or in another copy of the signer). Nothing was created; send it again |
| 502 | `database_unavailable` | Any database failure during a request; the detail does not repeat the cause, which is logged. `GET /healthz` answers 503 with this code when the database does not answer |
| 502 | `decision_not_published` | `POST /payments` whose decision could not be posted to the receipt log; nothing was signed and nothing stays reserved, so the same request can be sent again |
| 500 | `internal_error` | Anything else, logged; the detail is not returned |

### Who may open a grant

`POST /grants` makes the operator pay for an account, so it needs the bearer token from `POLICY_SIGNER_TOKEN`. The token is compared in constant time (both sides are hashed with SHA-256 and compared with `timingSafeEqual`); a missing, wrong or non-Bearer header gets 401, and nothing is created. Only `application/json` bodies are accepted (a `charset` parameter is fine); anything else gets 415, which also stops a browser form or a `text/plain` request from another site. The reads (`/healthz`, `/policy-key`, `GET /grants`, `GET /grants/:id`) need no token: everything they show is public on the ledger. They allow any origin, so the platform can read them from a browser: every answer to a `GET` on those paths, errors included, carries `Access-Control-Allow-Origin: *`, and an `OPTIONS` preflight on them that asks for `GET` is answered `204` with `Access-Control-Allow-Methods: GET`. A preflight that asks for any other method, or names none, gets no CORS headers (on `/grants` it is a `405`), so a page on another site cannot send `POST /grants` from a browser. The `POST` routes send no CORS headers, so a page on another site cannot read their answers. The token proves the caller knows the secret, not which lab it is: `labAccountId` is taken as given.

A request with no `Authorization` header and the two lab headers takes the second path, which needs no secret from the team. The body is `{"labGrantKey","labAccountId","labName","requestedAt","nonce"}`: `requestedAt` in whole Unix seconds, `nonce` 16 to 128 letters, digits, `_` or `-`, and no other field. `X-Probono-Lab-Key` is a public key of the lab's own account (raw ED25519, compressed ECDSA or DER hex), and `X-Probono-Lab-Signature` is that key's signature, 128 hex characters, over the canonical JSON bytes of the body, as `POST /payments` is signed. It is accepted only when, in this order:

1. the signer reads names from ENS (`names_not_from_ens` otherwise: the stand-in file cannot say who a lab is);
2. `labName` is `<label>.labs.probono.eth` (`lab_name_invalid`);
3. both headers are present and the key is a public key (`unauthorized`);
4. `requestedAt` is within 60 seconds of the signer's clock (`stale_request`);
5. `labName` resolves in ENS to `labAccountId` (`lab_name_mismatch`) and its `status` is not `delisted` (`lab_delisted`); a lab with no status record is accepted;
6. the key is one of the account's keys, read from the Mirror Node, that may sign alone: the account's key itself, a member of a threshold key with threshold 1, or the only key of a key list, at any depth (`lab_key_not_on_account`);
7. the signature verifies (`signature_invalid`);
8. the nonce was not seen in the last 5 minutes (`nonce_reused`); nonces are kept in the database, so a restart remembers them and a second copy of the signer sees them (see "Storage"). The nonce is used up once the signature verifies, even if a limit then refuses the opening, as before;
9. the limits below hold.

An ENS failure is a 502 `ens_unavailable` and a Mirror Node failure a 502 `mirror_unavailable`, never a refusal.

### Listing the grants

`GET /grants` returns the registry in the order the grants were opened, one page at a time: `{"grants": [...], "next": "<grantId>" | null}`. Each grant is `{grantId, account, state, spendingAllowed}`, derived from the ledger as for `GET /grants/:id`. `limit` sets the page size, 20 by default and at most 50; `after` is the `next` of the previous page, and `next` is `null` on the last page.

The request feed is read once per page and each grant's ledger from it, four grants at a time. A Mirror Node failure for one grant does not fail the list: that grant is `{grantId, account, error: "mirror_unavailable"}` and the others are listed as usual. If the request feed itself cannot be read, every grant on the page carries the marker. Any other failure is a 500.

The endpoint needs no token, and one page can take a feed read and about three Mirror Node requests per grant, so each page is kept for 10 seconds per `limit` and `after`, and identical requests that arrive together share one read. Without that, anyone repeating the request could use up the Mirror Node's rate limit that the payments and the closing job depend on. A read that fails is not kept; a page with `mirror_unavailable` markers is, for those 10 seconds.

### The open-grant limit

Before creating an account the service counts, from the ledger, the grants that are still open, and refuses with 409 at `MAX_OPEN_GRANTS` (default 50). A grant counts when it is:

- `awaiting_request` and its account is at most 30 minutes old;
- `open`;
- `active` and `spendBy` has not passed.

The same count, over the grants of one `labAccountId` only, must stay below `MAX_OPEN_GRANTS_PER_LAB` (default 3), on both paths, or the request is refused with 409 `too_many_open_grants_for_lab`. The operator pays about 1.5 HBAR for each account, so one registered lab must not be able to drain it.

Grants that close quickly do not count as open, so a lab could still open and abandon accounts in a loop. A second limit therefore counts, over the grants of one `labAccountId`, those whose accounts were created in the last 24 hours, and refuses with 429 `too_many_grants_for_lab_today` at `MAX_GRANTS_PER_LAB_PER_DAY` (default 10), on both paths. The creation time is read from the Mirror Node (`created_timestamp` of the grant account), not from the registry: the registry's `registered_at` is not used, since the registry is rebuilt from the ledger and imported rows have no time, while the ledger's creation time cannot be changed. Each time read is kept in memory, since it never changes. An account whose time cannot be read counts as created in the last 24 hours, so a Mirror Node failure never lets more through. The check runs in the same one-at-a-time turn as the open-grant limit.

It does not count when it is `awaiting_request` and older than 30 minutes, `expired`, `closed`, or `active` past `spendBy`. A grant whose state cannot be read (any Mirror Node failure) counts as open, and the count goes on with the next grant; if the request feed cannot be read, every grant counts as open. A read failure therefore never lets more grants through. Requests are handled one at a time, so concurrent requests cannot slip past the limit: inside one process by `oneAtATime`, and across every copy of the signer on one database by a Postgres advisory lock held from the first count to the registration (see "Storage"). A request waits at most 60 seconds (`OPENING_WAIT_MS`) for its turn in the process and at most 60 seconds (`OPENING_LOCK_WAIT_MS`) for the database lock; past either it gets 503 `opening_busy` and nothing is created. An opening that holds the turn is never cut off by these waits.

## The grant account

Created with:

- key `KeyList[policy, KeyList[lab, refund] threshold 1]`: `policy AND (lab OR refund)`, chosen in decision 0001, section "Nested grant key". Built in exactly one place, `buildGrantKey` in `src/grant-key.ts`;
- one automatic token association, so the first USDC transfer associates USDC;
- zero HBAR. The facilitator pays payment fees and the operator pays refund fees, so the account needs none;
- account memo `probono:grant:<grantId>`;
- transaction memo `probono:grant:<grantId> lab:<labAccountId>`.

`grantId` is `grant-` and 16 hex characters, inside the shared ID pattern `^[a-z0-9-]{4,40}$`.

### Checking the key before funding

`checkGrantKey(mirrorKey, policyKeyHex)`, exported from `@probono/shared` (and re-exported from this package), is a pure function with no dependencies. Donor and lab tools use the same function. Give it the `key` object the Mirror Node returns for the account (`GET /api/v1/accounts/<id>`) and the policy key from `GET /policy-key`. It decodes the protobuf itself and answers either `{ ok: true, keys: { policy, lab, refund } }` or `{ ok: false, reason, detail }`:

| Reason | Meaning |
| --- | --- |
| `malformed_key` | Not a `ProtobufEncoded` key, bad hex, truncated, trailing bytes, unknown fields |
| `wrong_structure` | Anything but a two-entry all-required key list of one simple key and a 1-of-2 threshold over two simple keys. The flat 2-of-3 key is refused here |
| `duplicate_keys` | Two of the three keys are the same |
| `policy_key_mismatch` | The first key is not the given policy key |

A donor should also compare `keys.lab` with the lab key the lab announced, when it has one.

## The registry

At startup the service rebuilds the registry from the ledger and uses that; if the rebuild fails, it refuses to start. The result is written to the `grants` table, which is only an index of it. The rebuild reads:

- the operator's successful `CRYPTOCREATEACCOUNT` transactions whose transaction memo is `probono:grant:<grantId> lab:<labAccountId>`;
- the created account's memo must be `probono:grant:<grantId>`, and the account must not be deleted;
- its key must pass `checkGrantKey` with this service's policy key; the lab grant key is read from it.

The lab account ID is not visible on the account itself, so it travels in the creation transaction's memo. Accounts that look like grants but fail a check are listed as skipped, with the reason. Grant accounts whose key names another policy key are listed separately as belonging to another policy key; they are not ours, and they are not counted as skipped (the network tests create such accounts on every run). Two accounts claiming one grant ID stop the rebuild.

The rebuilt registry replaces the stored one, as the file was replaced before: every grant the ledger shows is written (an existing row takes the ledger's values), and a stored grant the ledger does not show is dropped. One exception: a grant registered by `POST /grants` within 5 minutes (`LEDGER_CATCH_UP_SECONDS`) before the ledger read started is kept, because the Mirror Node may not show its account yet; another copy of the signer may have just opened it. The next startup settles it. The read, the deletion and the writes use the database's clock, and the replacement is one transaction under the registry lock. It logs `the ledger rebuild dropped <n> grants from the registry`, and for each dropped grant that came from the old file, `dropped imported grant <grantId> (account <accountId>): the ledger does not show it`.

### When registration fails

When the account was created but the insert into the registry fails, the service tries the same row again, 3 times in all (after 200 and 400 ms); a retry that finds the row already there counts as success. If all fail, it logs the grant ID, the account ID, the transaction ID and the cause on stderr, and answers 502 `grant_not_registered` with `grantId`, `accountId` and `transactionId` in the body. The grant stays pending in that process: at the start of every later opening turn it is inserted again, and until it is registered it counts toward `MAX_OPEN_GRANTS`, `MAX_OPEN_GRANTS_PER_LAB` and `MAX_GRANTS_PER_LAB_PER_DAY` as if it were in the registry. The next startup picks the account up from the ledger in any case. Another copy of the signer does not see a pending grant until it is registered.

```sh
npm run registry:rebuild            # compare; exit 1 if the ledger and the database differ
npm run registry:rebuild -- --write # merge the ledger into the database
```

The script reads the root `.env`, including `POLICY_SIGNER_DB_URL`, and migrates the database first. `--write` merges: an entry the ledger also holds is replaced by the ledger's version, an entry only the database holds is kept, and the ledger's other entries are added. No entry is dropped. Either way the script lists what it skipped and exits 1 if it skipped anything.

## Storage

One schema in a Postgres database, named by `POLICY_SIGNER_DB_URL`, through `pg` 8.23.1 (node-postgres: the plain, widely used driver with a connection pool and no ORM; the other TypeScript services are expected to use it too). On Dokploy every backend service shares one Postgres instance managed by Dokploy (`probono-db-hr40lv:5432`, database `probono`, reached over the external network `probono-db`), one schema per service. The signer logs in as `policy_signer`, which owns the schema `policy_signer` and has `search_path = policy_signer` set on the role; the `db-setup` service creates both. The signer never names a schema: its tables, `schema_migrations` included, land in `policy_signer` through the role's `search_path`, and it needs no right outside that schema. Its advisory locks are session locks any login may take; the lock keys (`hashtext('policy-signer:…')`) are the signer's own, so other services on the same database do not collide with them.

| Table | Holds |
| --- | --- |
| `grants` | The registry: `grant_id` (primary key), `account_id` (unique), `lab_grant_key`, `lab_account_id`, `position` (identity, the order of `GET /grants`) and `registered_at` (when a row was written by an opening or the ledger rebuild; empty for imported rows) |
| `signed_open_nonces` | `nonce` (primary key) and `used_at`, Unix seconds of the signer's clock |
| `registry_imports` | One row once the old file has been imported: its path, how many grants, when |
| `schema_migrations` | The migrations applied |

Nothing in it is the truth about money. The registry only says which accounts are ours; every answer about a grant still comes from the Mirror Node and the feed, and the open reservations are still rebuilt from the receipt log at startup and kept in memory.

### Migrations

Versioned SQL files in `migrations/` (`001_grant_registry.sql`, `002_signed_open_nonces.sql`), numbered from 001 with no gap; anything else in the folder stops the start. At startup, before anything else touches the database, the service takes the advisory lock `hashtext('policy-signer:migrations')`, creates `schema_migrations` if it is missing, and applies each file it has not recorded, each in its own transaction together with its row in `schema_migrations`. A migration that fails is rolled back and the service refuses to start. A rerun applies nothing; the files also use `IF NOT EXISTS`. Two copies starting together apply each file once.

### Who guards what

| Rule | Guarded by |
| --- | --- |
| The open-grant limits (`MAX_OPEN_GRANTS`, `MAX_OPEN_GRANTS_PER_LAB`) and the daily limit (`MAX_GRANTS_PER_LAB_PER_DAY`) | One opening at a time across every copy of the signer: the session advisory lock `hashtext('policy-signer:registry')`, held on one connection from reading the registry, through the counts and the account creation, to inserting the row. The counts themselves are still read from the Mirror Node, as above. Inside one process the requests still queue first, so one copy holds at most one connection for opening. The lock is taken with `pg_try_advisory_lock`, retried every 250 ms for up to 60 seconds, never with a blocking wait |
| A grant registered once | The primary key on `grant_id` and the unique constraint on `account_id`; a duplicate is refused with the old message (`grant … is already registered`, `account … is already registered`). The same lock also covers the import and the ledger rebuild |
| A nonce used once | The primary key on `nonce`: one `INSERT … ON CONFLICT (nonce) DO UPDATE … WHERE used_at <= now - 300` claims a nonce that is new or older than the window, atomically, and returns nothing to every other attempt. Older nonces are deleted after each claim |
| The import runs once | A transaction under the registry lock that checks `registry_imports` and that `grants` is empty, inserts every grant and the `registry_imports` row, and commits; or writes nothing |

If the lock's connection breaks (or its session is killed), Postgres releases the lock. A connection on which a query failed is closed, not reused. The import, the ledger rebuild and `registry:rebuild --write` take the same lock the same way but wait up to 10 minutes (`MAINTENANCE_LOCK_WAIT_MS`), then run in one transaction.

**Two copies of the signer are not yet safe for payments.** The rules above hold across copies, but the open reservations and the request IDs of `POST /payments` are still in each process's memory, so two copies could each approve a payment against the same unreserved room. Run one copy.

### Failures

Every connection of the pool is opened with `keepAlive` and these limits, none of which can cut off a legitimate opening, since an opening runs only short statements and holds its lock between them, outside any transaction:

| Limit | Value | Why |
| --- | --- | --- |
| `connectionTimeoutMillis` | 5 s | Getting a connection |
| `statement_timeout` | 15 s | Every statement here takes milliseconds |
| `lock_timeout` | 10 s | Row locks are held for milliseconds; the registry lock is never waited for inside a statement |
| `idle_in_transaction_session_timeout` | 60 s | Transactions (import, ledger rebuild, merge, migrations) do no network calls inside |
| `query_timeout` (client side) | 20 s | Also bounds a database that has stopped answering without closing the connection |

The closing job bounds its read of the registry at 30 seconds (`REGISTRY_READ_TIMEOUT_MS`) and logs `closing run failed: reading the registry took longer than 30000 ms`, then runs again at its next interval, so a hung database never stops it silently.

A database failure during a request is a 502 `database_unavailable`, logged with its cause; it is never a refusal and never a 4xx. `GET /healthz` asks the database `SELECT 1` and answers 503 when it gets no answer within 5 seconds, so the container health check and the deploy smoke check see it. At startup an unreachable database refuses to start with `cannot reach the database named by POLICY_SIGNER_DB_URL (<host>:<port>/<database>)` and the driver's reason, without the user or password.

### Importing the old registry file

Until this release the registry was the file at `GRANT_REGISTRY_PATH` (`/var/lib/policy-signer/grants.json` on Dokploy, in the `signer-registry` volume). At startup, after the migrations and before the ledger rebuild, the service imports it once: if the file exists, no import is recorded and `grants` is empty, it reads the file (`{ "version": 1, "grants": [...] }`, every record checked as before), inserts every grant with no `registered_at`, records the import, and logs `imported <n> grants from <path> into the database`. In any other case it logs why it did not (`no registry file`, `was imported on <time>`, `already holds grants`). It checks `registry_imports` and `grants` first and reads the file only when an import will actually run, so a leftover file, even a malformed one, never stops a start once the import is done or not needed. When an import does run, a malformed file, or one that names a grant twice, writes nothing and refuses to start. The import is one transaction under the registry lock, so two copies starting together import once.

The ledger rebuild that follows replaces the registry as described above, so an imported grant the ledger also shows is kept with the ledger's values, and one it does not show is dropped by the same startup. That is what happened before, when the file's contents were never used at startup: what the signer serves after startup is still the ledger's registry. The import guarantees that no grant of the old file is skipped on the way into the database, and the row in `registry_imports` records that it ran.

### Deploy order on Dokploy

1. `PROBONO_DB_POLICY_SIGNER_PASSWORD` is set in Dokploy (URL-safe, for example `openssl rand -hex 32`); without it `db-setup` skips the login and the signer cannot log in, so no grant opens and no payment is signed.
2. The `db-setup` service (from the platform API's branch) is in `compose.yaml`. `policy-signer` depends on it with `condition: service_completed_successfully`, so until that branch is merged, `docker compose config` fails on this branch alone (`depends on undefined service "db-setup"`) and it cannot deploy by itself; merge the platform API's branch first, or together.
3. Deploy: `db-setup` creates the login and schema, then `policy-signer` starts, migrates, imports `grants.json` once and rebuilds from the ledger. Check its log for `applied migrations 1, 2`, `imported <n> grants` and `policy signer on`.

On Dokploy the old volume stays mounted read-only for one release so the import can run. Once a deploy of this release has logged `imported <n> grants` (or `was imported on`), remove the `signer-registry` mount from `policy-signer` and the volume from `compose.yaml` in the next release, and then the volume itself in Dokploy.

## A grant's state

`deriveGrantState` in `src/grant-state.ts` is pure: terms, USDC transfers, topic messages, balance and the current time go in, the state comes out. `src/ledger.ts` fetches the inputs; `GET /grants/:id` calls it on every request, with no cache.

**Terms** come from the first `grant.request` on the request feed, by sequence number, whose `grantId` and `account` match the grant and whose payer is the registered lab account. Later requests and requests from other accounts are ignored.

**Credits** to the grant account, ordered by consensus time, each transaction ID counted once:

- one debited account, after the terms: a contribution from that account, accepted up to the remaining gap to the budget, the rest excess;
- the contribution that brings the accepted total exactly to the budget activates the grant, if its consensus time is not after `fundBy`. After activation every contribution is entirely excess;
- after `fundBy` on a grant not yet activated: entirely excess;
- several or no debited accounts, or before the terms (or with no terms): irregular, entirely excess, listed under `irregular`.

`grant.funding` messages are ignored.

**Returns** are the operator's debits (below), read with their transaction memo; see "Returning money and closing a grant" for how each one is attributed to the contributions.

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

`GET /grants/:id` returns the state, `spendingAllowed`, the terms, the account, `received`, `accepted`, `excess`, `spent`, `refunded`, `unexpected`, `balance`, `reserved`, `spendable`, `checkHolds`, `conserving`, the lists `reservations`, `contributions`, `irregular`, `payments`, `refunds`, `unexpectedDebits` and `returns`, and `closing`. Each contribution carries `returned` (what the ledger shows was given back to it so far) and `owed` (what is due to it now). `returns` lists the operator's debits with `transactionId`, `consensusTimestamp`, `memo`, `kind` (`excess`, `expired`, `unspent`, or `null` for a memo it cannot read) and `credits`. `closing` is `{ status, needsOperator, nextStep }`, see "Returning money and closing a grant". Amounts are decimal strings in USDC's smallest unit; all arithmetic is BigInt, and Mirror Node amounts are parsed without passing through a JavaScript number. `reserved`, `spendable` and `reservations` (`{ transactionId, amount, lapsesAt }`, the open ones only) come from `spendable` in `src/reservations.ts`, the same function the payment decision uses.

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
- Decisions for one grant are taken one at a time, from reading the ledger through to making the reservation (`oneAtATimePerKey` in `src/serialized.ts`). Different grants do not wait for each other. The closing job takes the same per-grant turn, so a payment decision and a closing step for one grant never overlap. Signing and publishing happen after the reservation is made, outside that turn.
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

The decision needs, for the provider's name, its account, its status and the Sepolia block the answer was read at (`ResolveProvider` in `src/provider-resolver.ts`). `PROBONO_NAME_SOURCE` chooses where that comes from (`src/name-source.ts`), and the startup line says which one is in use:

| `PROBONO_NAME_SOURCE` | Reads | Allowed |
| --- | --- | --- |
| `ens` (default, also when unset) | ENS on Sepolia, through `providerResolver` in `@probono/shared/ens`, via `SEPOLIA_RPC_URL` or the public RPC | always |
| `file` | the stand-in JSON named by `PROVIDER_DIRECTORY_PATH` | only when neither the request feed nor the receipt log is one of the two shared topics in `@probono/shared` (`0.0.11726411`, `0.0.11726414`). Otherwise the service refuses to start |

So the service cannot run on the stand-in by accident: the stand-in has to be named, and only on topics nobody else reads. The local stack and the network tests use it, because they create throwaway accounts that no ENS name points at.

**From ENS.** The name must be `<label>.providers.probono.eth`. Its `hedera.account` must equal the `payTo` the lab asked for, and its `status` must be exactly `active`. Each refusal keeps the reason the checks already use:

| The name | Decision |
| --- | --- |
| does not exist (every record is unset) | `provider_not_found` |
| has no valid `hedera.account` record | `provider_not_found` |
| is in another namespace (`open-models.labs.probono.eth`) or is not a Probono agent name (`node-1.probono.eth`) | `provider_not_found`, without reading ENS |
| resolves to another account than `payTo` | `payee_mismatch` |
| has `status=delisted` | `provider_delisted` |
| has any other status, or none | `provider_status_unknown` |
| cannot be read (RPC down, timeout, bad answer) | `resolver_failed`, never an approval |

Reads are strict: the signer gives the shared reader a client that asks viem for `strict` reads, so only the Universal Resolver's `ResolverNotFound` and `ResolverNotContract` count as unset records. Any other revert, such as a CCIP gateway's `HttpError` or a `ResolverError`, is a failed read. A failed read is an `EnsReadError` from the shared reader; the signer wraps it in `ProviderResolverError`, so the decision refuses with `resolver_failed` and logs `resolver failed for grant …, provider …: ENS read failed: …` with the reader's message. Only the configured RPC is asked; the signer does not fall back to another one, so the operator always knows which RPC answered the allowlist.

Every `policy.decision` that got as far as resolving the name carries `resolvedAccount` and `ensBlock`: the account the name resolved to and the Sepolia block the records were read at, both from the reader. If the RPC had pruned that block, the reader reads at the chain head and `ensBlock` is the block it first saw.

Nothing is cached. Each decision reads ENS again, so a delisting (`npm run ens -- delist <name>` in `packages/shared`) or a changed account counts from the next payment request, without a restart.

**The stand-in file** (`providerDirectoryStandIn`) is read on every lookup:

```json
{
  "block": 7123456,
  "providers": {
    "node-1.probono.eth": { "account": "0.0.11718303", "status": "active" },
    "node-2.probono.eth": { "account": "0.0.11718304", "status": "delisted" }
  }
}
```

The stand-in follows the ENS rules: a name that is not `<label>.providers.probono.eth` is `provider_not_found` without reading the file, and a name not in `providers` does not resolve (`provider_not_found`). A missing or malformed file is `resolver_failed`. Statuses are read as written, as above. The `block` is published as `ensBlock` but means nothing here; it is not read from Sepolia.

A resolver reports a failure by throwing `ProviderResolverError`. Any other error is treated as a bug: it is not turned into a refusal, nothing is published or reserved, and the answer is 500.

## Returning money and closing a grant

A job inside the service (`closingJob` in `src/closing-job.ts`) runs every `CLOSING_INTERVAL_SECONDS` and looks at every grant in the registry. For each one it takes the grant's turn (the one payment decisions take), derives the grant afresh from the ledger, asks the pure function `planClosing` in `src/closing.ts` for the next step, and carries out at most that one step. There is no manual trigger.

### What is owed

Every amount comes from the ledger, never from the service's memory.

- **Excess**: every contribution's `excess`, whatever the grant's state.
- **Refund of an expired grant**: every contribution's `accepted` amount, in full.
- **Refund of the unspent part**, once an `active` grant has its `grant.result` from the lab or is past `spendBy`, and no reservation is open: unspent is `accepted - spent`; each contribution's share is `unspent * accepted_i / accepted_total`, rounded down to the smallest unit, and whatever the rounding leaves over goes to the earliest contribution that had anything accepted. Integer arithmetic throughout (`unspentShares` in `src/returns.ts`). Shares are worked out per contribution; a donor with two contributions gets the sum of their two shares.

What has been returned is read from the operator's debits out of the grant account. Each credit of such a debit is attributed to the credited account's contributions in consensus order: first to their unreturned excess, then (except for an `excess` return) to their unreturned refund. `owed` is what is due minus what is attributed.

### When each step happens

| Situation | Step |
| --- | --- |
| Excess not yet returned | Return it now, whatever the state (memo kind `excess`) |
| `expired`, contributions not yet returned, and `fundBy` plus the 15-second Mirror Node margin has passed | Return every accepted amount and any excess in one transfer (`expired`) |
| `active`, result posted or `spendBy` passed, no open reservation | Refund the unspent shares and any excess in one transfer (`unspent`) |
| `active`, result posted or `spendBy` passed, a reservation is open | Wait for the reservation; the status is `returning_excess` while excess is owed (excess is still returned), `waiting_for_reservations` once none is |
| Nothing left to return, the grant ended (`active` and ending, or `expired` with at least one contribution), no `grant.closed` from the operator yet | Post `grant.closed` |
| A `grant.closed` from the operator is already on the feed | Nothing |

All credits of one step go into a single transfer, so a step happens completely or not at all, and a donor owed both excess and a refund in one step gets one credit for the sum. If nothing is unspent there is no transfer, and `grant.closed` follows at once. An expired grant that never received a contribution gets no `grant.closed`.

**The margin after `fundBy`.** The state turns `expired` the second after `fundBy`, but the Mirror Node can show a contribution that reached consensus just before `fundBy` a few seconds late. Refunding at once could hand back the contributions of a grant that was in fact activated. So the job does nothing for an `expired` grant (status `waiting_for_ledger`) until `fundBy` plus `MIRROR_CATCH_UP_SECONDS` (15) has passed, and decides from the ledger then.

`grant.closed` is posted from the operator's account to the request feed with `spent` and, in `refunds`, every credit of every return out of the grant (excess returns included) with its recipient, amount and transaction ID, so that `spent` plus the refunds equals what the grant received, less any irregular credits, which stay in the account (`needsOperator` `irregular_credit`). For an expired grant `spent` is `0`. The state rules do not change: an activated grant with this message is `closed`; a grant that was never activated stays `expired`.

### The transfer

Every return is an ordinary USDC transfer out of the grant account, built here (`signedReturn` in `src/return-transfer.ts`): one debit from the grant, one credit per recipient, a transaction ID for the operator (who pays the fee), a 120-second validity, frozen for the testnet nodes and signed with the policy key and the refund key, which together satisfy the grant key `policy AND (lab OR refund)`. It is submitted directly to Hedera, not through the facilitator. Because the operator pays the fee, the existing rule counts it as a refund.

**The memo** is `probono:return:<kind>:<grantId>`, with `<kind>` one of `excess`, `expired`, `unspent`; at most 63 bytes, inside Hedera's 100-byte limit. An operator debit whose memo does not have this form, names another grant, credits an account that did not contribute, or returns more than a contribution is owed is a return problem: the grant needs the operator and the job does nothing more for it.

**One recipient who cannot receive USDC blocks the whole step.** All credits of a step are in one transfer, so if a single donor account can no longer take USDC (it dissociated the token, was frozen or deleted, or requires a receiver signature), the transfer fails for everyone and no donor of that grant gets anything back. After three such failures the job stops trying and reports `return_failing`, see below. Only the operator can resolve it; the job does not split the step or leave the donor out.

**At most 9 recipients per step.** A Hedera transfer may hold at most 10 token adjustments (`ledger.tokenTransfers.maxLen`, default 10; the testnet's application properties, file `0.0.121`, do not override it). The grant's own debit takes one, so a step can credit 9 accounts (`MAX_RETURN_RECIPIENTS` in `src/closing.ts`). Measured on testnet on 2026-12-04: a transfer with 10 adjustments succeeded (`0.0.11700642-1796408203-110615101`), one with 11 passed precheck and then failed at consensus with `TOKEN_TRANSFER_LIST_SIZE_LIMIT_EXCEEDED` (`0.0.11700642-1796408206-677259201`), moving nothing. A step that would need more recipients is not split: the grant needs the operator.

### Never returning twice

- Before every step the grant is derived afresh from the ledger; a step the ledger already shows leaves nothing owed, so it is not made again.
- After submitting, the job waits, still holding the grant's turn, until the Mirror Node shows the transfer (up to 15 reads 2 seconds apart) before anything else happens for that grant.
- The outcome counts as known only when a receipt arrives. A `SUCCESS` receipt is a success; a receipt with another status means the transfer reached consensus and failed, so it cannot land later. The job logs the receipt status with the grant (for example `grant-…: unspent return 0.0.x-… of 10000 failed: TOKEN_NOT_ASSOCIATED_TO_ACCOUNT`) and backs off: after the first failure in a row it leaves the grant for 60 seconds, after the second for 120, and after the third it stops trying and reports the grant as needing the operator with `return_failing`. A successful return resets the count. The count lives in the process, so a restart gives the grant three more attempts. Anything else (a precheck error, a timeout, a lost connection), and a success the Mirror Node has not shown within the wait, is an unknown outcome: the job leaves the grant alone until the transfer's validity window and the Mirror Node margin have passed (its valid start plus 135 seconds, rounded up, the same `lapseOf` as reservations), then derives it again and decides from what the ledger shows.
- A `grant.closed` post whose receipt does not arrive, or that the feed does not show within the wait, holds the grant for 136 seconds in the same way; before posting, the job always checks that the feed does not already hold one from the operator.
- **After a restart** the service has forgotten what it submitted. The job does not run until `CLOSING_STARTUP_DELAY_SECONDS` (at least 136) have passed since startup, so anything submitted before the restart is either on the ledger or can no longer land.

### Closing status and the operator

`closing.status` is one of `not_started` (no terms, or not yet activated), `running` (active, nothing due), `returning_excess`, `waiting_for_reservations`, `refunding`, `posting_closed`, `closed` (the operator's `grant.closed` is on the feed), `nothing_to_return` (expired without contributions), `waiting_for_ledger` and `stopped`.

`waiting_for_ledger`: the check (`checkHolds`) is false, which happens for a few seconds after a transfer, or an `expired` grant is still inside the margin after `fundBy`; the job does nothing meanwhile. If the transaction list and the balance still disagree 60 seconds after the job first saw it (`LEDGER_DISAGREEMENT_REPORT_SECONDS`), it logs that once for the grant; the log line comes again only after they have agreed and then disagree anew.

Any error in a run is logged: one grant's failure as `closing <grantId> failed: …` (the job goes on with the next grant), and an error outside the handling of one grant, such as an unreadable registry, as `closing run failed: …`.

`needsOperator` lists why a person has to look at the grant. The job only reports these, in its log once per change and in `GET /grants/:id`; it never acts on them.

| Reason | Meaning | The job |
| --- | --- | --- |
| `irregular_credit` | A credit with no single contributor, or one that arrived before the terms | Leaves that credit in the account and goes on with the regular contributions |
| `unexpected_debit` | A debit nobody may make | Stops for the grant |
| `unrecognised_return` | A return problem, see "The memo" | Stops for the grant |
| `too_many_recipients` | A step would need more than 9 credits | Stops for the grant |
| `balance_short` | A step would move more than the account holds | Stops for the grant |
| `closed_message_too_large` | `grant.closed` would exceed the 1,024-byte message limit | Stops for the grant |
| `return_failing` | Three returns in a row reached consensus and failed, see "Never returning twice" | Stops trying for the grant until the service restarts; `GET /grants/:id` shows the status `stopped` |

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
| `npm run test:network:ens` | Only `test/network/ens.test.ts`: provider names read live from ENS, see below |
| `npm run test:db` | The database tests in `test/db/`, against a throwaway `postgres:17-alpine` container, as the non-superuser `policy_signer` in its own schema; needs Docker, nothing else |

`npm run test:db` starts one `postgres:17-alpine` container (labelled `probono.test=policy-signer-db`, published on a random port of 127.0.0.1, random password) and prepares the login and schema with the same statements as `deploy/dokploy/db-setup/setup.sh`: the login `policy_signer` (no superuser, no createdb, no createrole, no inherit) with `search_path = policy_signer`, and in each test's fresh database no `CREATE` on `public` for anyone and a schema `policy_signer` owned by that login that grants nothing to `PUBLIC`. The tests run as that login, not as a superuser. The container and its volume are removed at the end, also when a test fails. It covers the login itself (not a superuser, no inherit, working in `policy_signer`, no `CREATE` on `public`), every table landing in `policy_signer` and nowhere else, the session advisory lock taken by that login, the migrations from empty, a rerun and two copies migrating together, and a failing migration rolled back; the import, a rerun that imports nothing, no second import after the ledger dropped the imported rows, no file, a registry that already holds grants, a malformed file and a file that repeats a grant, two copies importing together; the ledger rebuild after the import; with two copies of the signer on one database, six concurrent openings for one lab against a per-lab limit of 1 and eight against a daily limit of 3; two copies registering one grant at once, and one account under two grant IDs; ten concurrent uses of one nonce across two copies, the five-minute window, a nonce remembered across a restart, and old nonces deleted; a database that stops answering. `npm run check` stays offline and needs no Docker; its database tests only reach for `127.0.0.1:1`, where nothing listens.

The tests that open grants through the network (`test/network`, and the outside users in `agents/tools` and `agents/grant-tools`) keep the registry in memory (`MemoryGrantRegistry`), as they kept it in a temporary file before; the unit tests do the same.

`npm run test:network` reads only `HEDERA_OPERATOR_ID` and `HEDERA_OPERATOR_KEY` from the root `.env`. Each run generates a throwaway policy key, refund key and bearer token, creates its own scratch topics, and keeps its registry in a temporary directory. It never uses `POLICY_KEY`, `REFUND_KEY`, `POLICY_SIGNER_TOKEN` or the two topics in the shared config. It runs four files; `npm run test:network -- test/network/closing.test.ts` runs one.

`test/network/closing.test.ts` spends, from the operator: one lab account with 3 HBAR; one payee, two donor and five limit-probe accounts with no HBAR; two scratch topics; two grant accounts (about 1.5 HBAR in fees each); two `grant.request` and one `grant.result` from the lab account, one `policy.decision` and two `grant.closed` from the operator; the fees of the USDC transfers. It moves 0.028 USDC to the two donors (0.010001 and 0.017999), of which 0.01 USDC is paid to the payee through Blocky402; the grants return the rest, and the donors send it back to the operator at the end. The two limit probes send 0.000009 USDC to nine throwaway accounts (10 adjustments) and try 11 adjustments, which fails at consensus for its fee only. The closing job runs every 3 seconds with no startup delay, which is safe only because the policy key is new to the run. The test opens a grant funded by two donors (0.007001 and 0.015999 USDC against a 0.02 budget, so 0.003 is excess), sees the excess returned while the grant is active, pays one 0.01 call, posts the lab's result, and waits until the grant closes on its own: refunds 0.003501 and 0.006499 by the formula, balance zero, state `closed`, one `grant.closed` on the scratch topic. A second grant gets 0.003 and 0.002 USDC with a 45-second deadline and must return both in full in one transfer, end at zero and stay `expired`. Then it waits three more runs and checks that nothing more was sent or posted. The IDs are in `evidence.json` in the run's temporary directory.

`test/network/ens.test.ts` reads ENS on Sepolia (through `SEPOLIA_RPC_URL` from the root `.env`, or the public RPC) and writes nothing to it. It resolves `open-models`, `retired-node` and `test` under `providers.probono.eth` with their accounts, statuses and block; decides five payment requests against a made-up funded grant with the real ENS resolver (the active provider and its account approved; the delisted provider, a name that does not exist, `open-models.labs.probono.eth` and the active provider with another payee refused, each with its own reason); publishes the five `policy.decision` messages to a scratch topic and reads them back, checking `resolvedAccount` and `ensBlock` on each one that resolved a name; and points the resolver at `http://127.0.0.1:1` to see `resolver_failed` with the cause logged. It spends one scratch topic and five topic messages from the operator. The approval names a transaction that is never submitted.

`test/network/signer.test.ts` spends, from the operator: one lab account with 3 HBAR, one scratch topic, four grant accounts at about 1.5 HBAR in fees each, two `grant.request` messages on the scratch topic, and 0.025 USDC moved into one grant account, where it stays.

`test/network/payments.test.ts` spends, from the operator: one lab account with 3 HBAR, one payee account with no HBAR, two scratch topics (request feed and receipt log), one grant account (about 1.5 HBAR in fees), one `grant.request` from the lab account, eleven `policy.decision` messages on the scratch receipt log, and 0.020002 USDC into the grant account. Of that, 0.01 USDC is paid to the payee through Blocky402, which pays that transaction's fee; the rest stays in the grant account. It also writes a throwaway provider directory. It opens and funds a grant, checks that malformed, unsigned, wrongly signed and stale requests get a 4xx and reserve nothing, gets eight refusals with their reasons, has one payment approved, countersigns it with the lab grant key and settles it through the facilitator's `/verify` and `/settle`, waits until the grant shows it as spent and no longer reserved, holds a second approval open and checks that the reservations rebuilt from the receipt log equal the open ones, gets `over_budget`, and finally reads the scratch receipt log: eleven valid `policy.decision` messages from the operator.

The grant test starts from a registry rebuilt from the ledger (empty, since the policy key is new), checks that `POST /grants` without the token gets 401, and opens four grants through the HTTP API. It checks the first account's key with `checkGrantKey` and shows an `awaiting_request`, an `active` (0.02 budget funded with 0.01 and 0.015) and an `expired` grant. Finally it rebuilds the registry from the ledger, which must equal the registry it served and match what a startup rebuild gives. The IDs it used are written to `evidence.json` in the run's temporary directory, whose path it prints.

## Files

| File | Holds |
| --- | --- |
| `src/grant-key.ts` | `buildGrantKey`, `describeGrantKey` |
| `src/grant-id.ts` | `newGrantId` |
| `src/open-grant.ts` | `POST /grants`: validation, the open-grant limit (one request at a time), account creation, registration |
| `src/signed-open.ts` | The signed path of `POST /grants`: the body, the lab's name and status, the key on the lab's account, the signature, the clock window and the nonces |
| `src/server.ts` | HTTP routes, the bearer token and content-type checks, error mapping |
| `src/hedera.ts` | The SDK account creation |
| `src/registry.ts` | The registry type, `MemoryGrantRegistry` for tests, record checks, reading the old file |
| `src/registry-postgres.ts` | `PostgresGrantRegistry`: the registry in Postgres, the opening lock, the ledger replacement, the import |
| `src/nonces-postgres.ts` | `PostgresNonceStore`: nonces of signed openings in Postgres |
| `src/database.ts` | The pool, `SELECT 1` for `/healthz`, the startup connection check, `DatabaseError` |
| `src/migrations.ts`, `migrations/*.sql` | The migrations and running them |
| `src/grant-list.ts` | `GET /grants`: the page query, the page and the per-grant error marker |
| `src/registry-rebuild.ts`, `src/rebuild-command.ts`, `scripts/rebuild-registry.ts` | Rebuilding the registry from the ledger |
| `src/grant-state.ts` | `deriveGrantState`, pure |
| `src/ledger.ts` | Fetches the inputs, counts grants toward the limit, shapes the response |
| `src/reservations.ts` | `spendable`, `lapseOf`, `ReservationStore` |
| `src/payment-request.ts` | Parsing the payment request, the signature, the clock window |
| `src/decide-payment.ts` | `decidePayment`, the checks and their reason codes |
| `src/token-transfer.ts` | `frozenTokenTransfer`: the one USDC transfer builder payments and returns share (debit, credits, fee payer, 120-second validity, optional memo) |
| `src/payment-transfer.ts` | Building, freezing and signing the transfer |
| `src/payments.ts` | `POST /payments`: authentication, repeated requests, one decision per grant at a time, reservation, publishing, signing |
| `src/returns.ts` | The return memo, the unspent shares, what each contribution is owed and has been returned, pure |
| `src/closing.ts` | `planClosing`: the next closing step, the closing status, what needs the operator; pure |
| `src/return-transfer.ts` | Building, signing (policy and refund key) and submitting a return, reading its outcome |
| `src/closing-job.ts` | The closing job: startup delay, one step per grant per run in the grant's turn, waiting for the Mirror Node, holding a grant after an unknown outcome; `repeatEvery` |
| `src/decision-log.ts` | The `policy.decision` message, publishing it, rebuilding reservations from the log |
| `src/provider-resolver.ts` | `ResolveProvider` and the stand-in provider directory |
| `src/mirror.ts` | Mirror Node reads |
| `src/settings.ts` | Environment |
| `src/app.ts`, `src/main.ts` | Wiring; start with the database connected and migrated, the old file imported once, the registry rebuilt from the ledger and the reservations rebuilt from the receipt log; `wireSigner` builds the payment desk and the closing job around one per-grant turn and feeds the job's `return_failing` into `GET /grants/:id`; the closing job on its timer |

## Not built yet

- **Audit draw:** publish the seed hash at epoch start and reveal it at the end (`audit.epoch`), so the auditor ([`../auditor`](../auditor/README.md)) samples calls nobody could pick in advance.
