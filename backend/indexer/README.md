# Indexer and API

Turns public ledger data into the state the app and agents read. It has no authority: anyone can recompute it.

- **Sources:** HCS topic messages, grant-account balances and transfers (Mirror Node REST).
- **Grant state:** requested, funded, active, closed, refunded.
- **Ledgers:** contributions per donor, spend vs budget, receipt matching (flag transfers without exactly one receipt).
- **Provider scores:** replay `audit.result` through the public formula.

## What is built

Payments and receipts (T09). Once a minute the indexer reads the escrow account's transfers and the receipt log from the Mirror Node, keeps both in Postgres, matches each payment to its receipt and serves the result at `GET /payments` and `GET /receipts`.

Not built yet: grants, contributions, the request feed, and telling which grant a payment belongs to.

## The escrow account

Donors pay into one escrow account. A lab, with the policy signer's co-signature, pays providers out of it through x402 at the provider gateway. Every transfer out of the escrow is a payment.

The escrow does not exist yet; until it does, the labs' own accounts stand in for it. `INDEXER_ESCROW_ACCOUNT` therefore takes one account, or a few, comma-separated.

A payment is a successful `CRYPTOTRANSFER` whose fee another account paid, in which the escrow's balance in USDC goes down and exactly one other account goes up by the same amount. That is the shape of an x402 payment: the facilitator pays the network fee, so the escrow's debit is the price and nothing else. Not read as payments: transfers into the escrow, transfers the escrow sent and paid the fee for itself (a refund, say), transfers that split the amount between several accounts, and transfers in another asset. An executed scheduled transfer counts like any other.

## Payment states

| State | Meaning |
| --- | --- |
| `settled` | The transfer is on the ledger; its receipt may still come. |
| `matched` | A valid receipt names the transfer. |
| `unmatched` | No valid receipt came within the receipt window, 5 minutes by default. Final, as long as the receipt topic and window stay as they are. |

A receipt is valid for a payment when all of these hold:

1. it names the payment's transaction ID;
2. it was posted by the payment's payee: the account that paid for the HCS message, which the network sets and the message cannot;
3. it states the amount that was paid;
4. it reached consensus within the window after the payment;
5. it is the first such receipt: a later one from the payee for the same payment and amount is a duplicate.

The topic is open, so anyone can post a receipt naming any payment. Rule 2 makes such a receipt count for nothing, and because a duplicate is judged per payment, sender and amount, a stranger who posts first cannot take the provider's place.

The window is measured on consensus times, so the answer does not depend on when the indexer ran. A payment is called `unmatched` only once the receipt log has been read to its end, in a read that began when the Mirror Node had already taken in the ledger up to at least the window plus 30 seconds after the payment. The time comes from the Mirror Node (the end of its newest block), not from this host's clock, so a Mirror Node that falls behind delays `unmatched` rather than calling it early; the 30 seconds cover one Mirror Node cluster trailing another. With the one-minute poll, `unmatched` shows 5.5 to 6.5 minutes after the payment.

States are worked out against the configured receipt topic and window. Changing `INDEXER_RECEIPT_TOPIC` or `INDEXER_RECEIPT_WINDOW` works every payment out again: when the provider gateway moves from the scratch topic to the shared receipt log, payments matched by scratch receipts turn `unmatched`.

## Receipts

Every `usage.receipt` on the receipt log is kept, valid or not. A message counts as one only if it passes the rules every reader of the topic applies (`packages/shared/validate.go`): at most 1024 bytes of UTF-8, valid by the [schema](../../packages/shared/schemas/messages/usage.receipt.json), and in canonical JSON (RFC 8785) byte for byte. Other messages are skipped: other message types share the log. A part of a chunked message is judged like any other message, as the shared readers do.

An invalid receipt carries the first reason that applies:

| Reason | Meaning |
| --- | --- |
| `no_transfer` | No payment out of the escrow has its transaction ID. Also shown for a receipt read before its payment, until the payment is read. |
| `not_from_payee` | Posted by an account other than the payee. |
| `amount_mismatch` | States another amount than was paid. |
| `duplicate` | An earlier receipt from the payee names the same payment and amount. |
| `late` | Reached consensus after the receipt window. |

## Run

Needs Docker, or Go 1.26 and a Postgres.

```sh
cp .env.example .env    # set INDEXER_ESCROW_ACCOUNT
docker-compose up -d --build
curl http://127.0.0.1:8084/payments
```

With Colima: `docker-compose --context colima up -d --build`.

With `go run`, start only the database in Docker:

```sh
docker-compose up -d postgres
set -a; . ./.env; set +a
go run .
```

Settings are in [`.env.example`](./.env.example). Required: `INDEXER_DATABASE_URL` and `INDEXER_ESCROW_ACCOUNT`. Defaults: testnet USDC, the shared receipt log `0.0.11726414`, a 5-minute receipt window and a one-minute poll. The provider gateway posts to the scratch topic `0.0.11730527` for now; set `INDEXER_RECEIPT_TOPIC` to read it.

## API

Read-only, JSON, no authentication: everything it serves is public ledger data. CORS allows any origin unless `INDEXER_CORS_ORIGINS` lists the allowed ones.

Both lists come in pages, newest first, by `id`: an integer that counts up in the order the indexer stored the entries (for one escrow account and one receipt topic, the order of consensus).

- `limit` is the page size, 1 to 1000, default 100.
- `before` asks for the entries with an `id` below it; without it the page is the newest one.
- `next` in the answer is the path of the following page (`/payments?before=101&limit=100`), or `null` on the last one.

A new entry goes on the first page and leaves the later ones as they were, so a client walking the pages misses nothing and sees nothing twice.

The API is described in OpenAPI 3.1 at `GET /openapi.json` ([`internal/server/openapi.json`](./internal/server/openapi.json)) and shown with Swagger UI at `GET /docs`; the bare address redirects there. Live: https://indexer.fluffyliberta.com/docs. A test checks the spec against the code: its paths are served, its schemas list exactly the fields the API writes, and its enums are the states and reasons the store gives.

Both lists also carry:

- `receiptTopic` and `receiptWindowSeconds`, the rules the states were worked out by;
- `indexedAt`, the time the list is complete up to: everything the Mirror Node showed then is in it. It is `null` until every source has been read once after a start.

### `GET /payments`

The newest payments, newest first.

```json
{
  "payments": [
    {
      "id": 15,
      "txId": "0.0.7162784-1796402565-237310203",
      "consensusTimestamp": "1796402576.772887104",
      "settledAt": "2026-12-04T16:42:56.772887104Z",
      "payer": "0.0.11669075",
      "payee": "0.0.11716993",
      "asset": "0.0.429274",
      "amount": { "value": "15000000", "decimals": 6, "symbol": "USDC" },
      "status": "matched",
      "receipt": { "sequence": 5, "consensusTimestamp": "1796402580.373057825", "postedBy": "0.0.11716993" }
    }
  ],
  "next": "/payments?before=15&limit=1",
  "receiptTopic": "0.0.11730527",
  "receiptWindowSeconds": 300,
  "indexedAt": "2026-12-04T19:22:52.534630805Z"
}
```

- `txId` is in the Mirror Node form; HashScan takes it as it is.
- `amount.value` is an integer string in the asset's smallest unit.
- `receipt` is the receipt that matched, `null` unless `status` is `matched`.

### `GET /receipts`

The newest receipts on the receipt log, newest first.

```json
{
  "receipts": [
    {
      "id": 5,
      "sequence": 5,
      "consensusTimestamp": "1796402580.373057825",
      "postedAt": "2026-12-04T16:43:00.373057825Z",
      "postedBy": "0.0.11716993",
      "txId": "0.0.7162784-1796402565-237310203",
      "amount": "15000000",
      "state": "valid",
      "reason": null,
      "message": { "amount": "15000000", "model": "claude-opus-5-5", "provider": "test.providers.probono.eth", "...": "..." }
    }
  ],
  "next": null,
  "receiptTopic": "0.0.11730527",
  "receiptWindowSeconds": 300,
  "indexedAt": "2026-12-04T19:22:52.534630805Z"
}
```

- `txId` and `amount` are as the receipt states them, with the seconds of `txId` written as the Mirror Node writes them (no leading zeros); `amount` is a string in the smallest unit.
- `reason` is one of the reasons above, `null` when `state` is `valid`.
- `message` is the `usage.receipt` byte for byte as posted. It holds text anyone can post; the API sends it as `application/json` with `X-Content-Type-Options: nosniff`.

Errors are `{"error": {"message": "...", "code": "..."}}`: `400 invalid_limit`, `400 invalid_before`, `503 store_unavailable`.

### `GET /healthz`

`200` with `ok` while the process serves requests. It does not check the database or the Mirror Node.

The Docker image's `HEALTHCHECK` runs `/indexer healthcheck`, which asks this endpoint on the address in `INDEXER_ADDR` (the loopback when it listens on every interface): the image has no shell or curl. Docker, docker-compose and Coolify show the container as healthy from it.

## How it reads the ledger

- One cursor per source: for the escrow's transfers, the consensus time of the last entry read; for the receipt log, the sequence number of the last message. Each pass asks the Mirror Node for what came after it, 100 entries at a time.
- A page and the new cursor are stored in one database transaction. A payment is keyed by its transaction ID, a receipt by its topic and sequence number. A crash between the two leaves nothing half done, and reading a page twice changes nothing.
- Before reading the receipt log, the indexer asks the Mirror Node how far it has taken in the ledger (the end of its newest block). Once the log has been read to its end, that time is stored with its cursor. It is what lets a payment be called `unmatched`.
- The database holds ledger facts only. States are worked out in the queries that read them. With an empty database the indexer reads every source from the start and arrives at the same rows and the same answers.
- A new account is read from the start of the Mirror Node's history. The Mirror Node searches 60 days at a time and answers each stretch with what it holds and a link to the stretch's end; the cursor moves to that end once it is 30 seconds in the past. The first pass makes one request per 60 days before the account's first transfer.
- A page the indexer cannot read in full, including a gap in the topic's sequence numbers, is an error and is read again on the next pass. The cursor never moves past an entry that was not understood. A message that is not a valid receipt is not an error: it is skipped.

To read everything again, empty the tables; do not move a cursor back by hand. A receipt read again below an already stored first receipt for the same payment would break the duplicate rule and stop the receipt log at that page.

## Schema and migrations

The schema is a series of [goose](https://github.com/pressly/goose) SQL migrations in [`internal/store/migrations`](./internal/store/migrations), built into the binary. At start the indexer applies the ones the database has not had, in the order of their numbers, and logs them ("migrations applied"). It holds a Postgres advisory lock while it does, so two indexers that start together do not migrate at once. goose keeps the applied versions in the table `goose_db_version`.

`00001_init.sql` creates the tables with `IF NOT EXISTS`, so a database made before goose was added is taken over as it is. `00002_ids.sql` gives payments and receipts an identity column `id` as their primary key, the one the API pages by; the natural keys (`tx_id`, `(topic_id, seq)`) stay unique, which keeps reading a page again harmless. Rows stored before it are numbered by consensus time.

To change the schema, add the next migration; never edit one that has run somewhere:

```sh
go run github.com/pressly/goose/v3/cmd/goose@v3.30.2 -dir internal/store/migrations -s create add_something sql
```

Write the `-- +goose Up` and `-- +goose Down` sections, and run the store tests: they apply every migration, take them all down and up again, and take over a database from before goose. Because the tables hold facts only, a migration that cannot keep the data can drop it instead: the indexer reads it all again from the Mirror Node.

To see what a database has had, with the goose CLI:

```sh
go run github.com/pressly/goose/v3/cmd/goose@v3.30.2 -dir internal/store/migrations postgres "$INDEXER_DATABASE_URL" status
```

## Tests

```sh
go test ./...
```

The store tests need a Postgres and are skipped without one:

```sh
docker-compose up -d postgres
INDEXER_TEST_DATABASE_URL=postgres://indexer:indexer@127.0.0.1:5432/indexer go test ./...
```

Each test works in its own schema and drops it at the end. The receipt tests read the shared fixtures in `packages/shared/fixtures` and are skipped when the indexer is copied out of the repository.
