# Indexer and API

Turns public ledger data into the state the app and agents read. It has no authority: anyone can recompute it.

- **Sources:** HCS topic messages, grant-account balances and transfers (Mirror Node REST).
- **Grant state:** requested, funded, active, closed, refunded.
- **Ledgers:** contributions per donor, spend vs budget, receipt matching (flag transfers without exactly one receipt).
- **Provider scores:** replay `audit.result` through the public formula.

## What is built

Grants (T15). Once a minute the indexer reads the request feed from the Mirror Node, keeps in Postgres each grant whose account the policy signer opened for it, with the `grant.result` and `grant.closed` notices posted for it, and serves them at `GET /grants` and `GET /grants/{grantId}`.

Payments and receipts (T09, per grant since T15). In the same pass it reads every movement of USDC on the grants' accounts and the receipt log, keeps both, picks out the payments to providers, matches each to its receipt and serves the result at `GET /payments`, `GET /grants/{grantId}/payments` and `GET /receipts`. One payment, with the whole receipt that matched it, is at `GET /payments/{txId}` (T23, for the auditor).

Still to come in T15: contributions and refunds, which the indexer already keeps but does not serve; the grant states built on them; and the check that what came into a grant's account equals what went out of it plus what is left.

## Grant accounts and payments

Each grant has its own account, opened by the policy signer (see "Grants"). Donors pay into it; the lab, with the policy signer's co-signature, pays providers out of it through x402 at the provider gateway; once the grant is over, the signer returns what is left to the donors. The indexer reads the accounts of the grants it keeps, those `/grants` lists: of the configured request feed and operator.

It keeps every movement of the asset on a grant's account in the table `transfers`, whatever it is: every successful record that changed the account's balance in the asset, of any type, child records included, as the policy signer counts them. An asset moves by more than a `CRYPTOTRANSFER`: a transfer through the token's ERC-20 facade or a system contract is a child record of the contract call, and an airdrop that settles at once is a `TOKENAIRDROP`. For each record it stores the transaction ID, the consensus time, the type and the nonce (0 for a transaction, 1 and up for its child records), the account's net change (negative when the balance went down), the account that paid the fee (the one in the transaction ID; for a child record, the parent's), the memo, and the net change of every other account that moved in the asset. A child record has its parent's transaction ID, so transfers are told apart by consensus time, which is each record's own. These are facts only: whether a transfer is a contribution, a payment or a refund is worked out when it is read, so a new rule needs no new read of the ledger. Contributions and refunds are kept, but not served yet.

A transfer is a payment when all of these hold:

1. it is a top-level `CRYPTOTRANSFER`: a transaction of that type, not a child record (its nonce is 0);
2. the grant account's balance in the asset went down, by some amount;
3. the facilitator paid the fee: the account in the transaction ID is `INDEXER_FACILITATOR` (default `0.0.7162784`, the testnet facilitator's fee payer in `packages/shared/config/probono.json`);
4. exactly one other account moved in the asset, and it went up by the same amount: the payee.

That is the shape of an x402 payment: the facilitator submits the transfer and pays the network fee, so the grant account's debit is the price and nothing else. The payer is the grant's account. Not read as payments: credits to the account (contributions); a debit whose fee another account paid, above all a refund, which the operator sends a donor and pays the fee for; a debit split between several accounts; a debit by a record of another type or by a child record, even under a transaction ID the facilitator paid for; and transfers in another asset. An executed scheduled transfer counts like any other. Rule 1 also keeps a transaction ID to one payment at most, which receipts rely on: a child record has its parent's ID.

The asset is a token, testnet USDC unless `INDEXER_ASSET` names another, as grants settle in USDC. The indexer refuses HBAR (`0.0.0`) and does not start with it: in HBAR every transfer also moves its fee, out of the fee payer and into the node and fee accounts, so no transfer would meet rule 4. It also refuses a facilitator that is the operator account: the operator pays the fee of its refunds, so each refund to one donor would read as a payment.

Only the grants' accounts are read, so a transfer out of any other account is not a payment here, whatever its shape. The payments the indexer read before T15 out of a lab's own account are no longer listed; migration `00004` drops them (see "Schema and migrations").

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

States are worked out against the configured receipt topic and window. Changing `INDEXER_RECEIPT_TOPIC` or `INDEXER_RECEIPT_WINDOW` works every payment out again: when the provider gateway moves from the scratch topic to the shared receipt log, payments matched by scratch receipts turn `unmatched`. Which transfers are payments is worked out the same way, against the configured facilitator: changing `INDEXER_FACILITATOR` changes the list at once, without reading the ledger again.

## Receipts

Every `usage.receipt` on the receipt log is kept, valid or not. A message counts as one only if it passes the rules every reader of the topic applies (`packages/shared/validate.go`): at most 1024 bytes of UTF-8, valid by the [schema](../../packages/shared/schemas/messages/usage.receipt.json), and in canonical JSON (RFC 8785) byte for byte. Other messages are skipped: other message types share the log. A part of a chunked message is judged like any other message, as the shared readers do.

An invalid receipt carries the first reason that applies:

| Reason | Meaning |
| --- | --- |
| `no_transfer` | No payment out of a grant's account has its transaction ID: there is no such transfer, it is not a payment, or it went out of an account that is not a grant's. Also shown for a receipt read before its payment, until the payment is read. |
| `not_from_payee` | Posted by an account other than the payee. |
| `amount_mismatch` | States another amount than was paid. |
| `duplicate` | An earlier receipt from the payee names the same payment and amount. |
| `late` | Reached consensus after the receipt window. |

## Grants

A grant starts with the policy signer (`backend/policy-signer`): it opens a Hedera account for the grant, the grant's own, with its operator account paying the fee. The lab then posts a `grant.request` naming that account in `account` on the request feed, the HCS topic `0.0.11726411` (`INDEXER_REQUEST_FEED`). Donors pay into the grant's account and providers are paid out of it; the indexer reads those transfers from the account (see "Grant accounts and payments").

The feed has no submit key: anyone can post anything there. A `grant.request` becomes a grant when all of these hold:

1. it passes the rules every reader of the feed applies (`packages/shared/validate.go`): at most 1024 bytes of UTF-8, a `grant.request` by the [schema](../../packages/shared/schemas/messages/grant.request.json), a `budget` equal to the sum of `calls` × `unitPrice` over the plan, `fundBy` not after `spendBy`, and canonical JSON (RFC 8785) byte for byte;
2. the Mirror Node shows that the account was created by a successful `CRYPTOCREATEACCOUNT` whose fee the operator paid (the account in its transaction ID is `INDEXER_OPERATOR_ACCOUNT`), with the transaction memo `probono:grant:<grantId> lab:<labAccountId>` for the request's `grantId`;
3. the account's memo is `probono:grant:<grantId>` for the same `grantId`;
4. it was posted by the `labAccountId` of that creation memo: the account that paid for the HCS message, which the network sets and the message cannot;
5. it is the first request on the feed, by sequence number, that passes the rules above for its `grantId`, and the first for its `account`.

These rules follow the policy signer's: it finds its grant accounts by rules 2 and 3 when it rebuilds its registry, and takes a grant's terms from the first request posted by the lab ("The registry" and "A grant's state" in its README). The lab account is not visible on the account itself, so it travels in the creation memo, which only the operator could have written. Nothing else is checked: the ENS name in `lab` is taken as it is.

The signer's rebuild also skips a grant account that was deleted, and one whose key does not hold its own policy key. The indexer checks neither: a deletion comes after the request, and judging by it would make the grants depend on when the feed was read; the policy key is the signer's, and the indexer is not given it. So `/grants` can list a grant the signer no longer keeps, or one that a signer with another policy key opened through the same operator (the signer's network tests make such accounts, though they post their requests on topics of their own).

Because rule 5 counts only requests that pass the others, a stranger who posts a request for a lab's grant first cannot take the lab's place, and a lab that posts a broken request can post it again. A later request for a grant ID or an account already taken is skipped, as is any message that fails rule 1. A request that fails rule 2, 3 or 4 is refused: it is logged at Info with its sequence number and the reason, and not stored.

| Reason | Meaning |
| --- | --- |
| `no_account` | The Mirror Node does not show the account, or no account can have its ID. |
| `not_created_by_operator` | No successful `CRYPTOCREATEACCOUNT` paid by the operator created the account. |
| `creation_memo_mismatch` | The creation transaction's memo is not `probono:grant:<grantId> lab:<labAccountId>` for the request's grant ID. |
| `account_memo_mismatch` | The account's memo is not `probono:grant:<grantId>` for the request's grant ID. |
| `not_from_lab` | Posted by another account than the lab the creation memo names. |

Grants are read from the configured feed for the configured operator. Set to another feed or another `INDEXER_OPERATOR_ACCOUNT`, the indexer reads the feed from its start and judges every request by the new setting, as an empty database would: the grants whose accounts the old operator created are no longer listed, nor are their payments, and only the new operator's `grant.closed` counts. They stay stored, with what was read from their accounts, and are listed again if the setting goes back.

### Results and closings

Every `grant.result` and `grant.closed` that passes the shared rules is kept, with the account that posted it, whoever that is. Which one counts is worked out when a grant is read: a `grant.result` counts when the grant's lab account posted it, a `grant.closed` when the configured operator did. Of those that count, the first by sequence number is the one shown. A notice may come before or after the request on the feed; as for the signer, the order does not matter.

### Live and finished

A grant is live until it is finished. It is finished when a `grant.closed` from the operator names it, or once more than an hour has passed since its `spendBy`: in that hour the signer may still return money. A grant whose budget is spent stays live. This stands in for the signer's grant states (`open`, `active` and the rest), which need the contributions the indexer keeps but does not count yet. Whether a grant is live is worked out when the API answers; it also sets how often the grant's account is read (see "How it reads the ledger").

## Run

Needs Docker, or Go 1.26 and a Postgres.

```sh
cp .env.example .env    # set INDEXER_OPERATOR_ACCOUNT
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

Settings are in [`.env.example`](./.env.example). Required: `INDEXER_DATABASE_URL` and `INDEXER_OPERATOR_ACCOUNT`, the policy signer's operator account (its `HEDERA_OPERATOR_ID`; on testnet `0.0.11700642`, the operator of the signer that opened the two grants on the feed). Defaults: testnet USDC (`INDEXER_ASSET`, a token; HBAR is refused), the facilitator's fee payer `0.0.7162784` (`INDEXER_FACILITATOR`, which cannot be the operator), the shared receipt log `0.0.11726414`, the request feed `0.0.11726411`, a 5-minute receipt window and a one-minute poll. The provider gateway posts to the scratch topic `0.0.11730527` for now; set `INDEXER_RECEIPT_TOPIC` to read it. The setting that named the account payments were read from before T15 is no longer read; if it is still set, the indexer logs a warning at start and runs as usual (see [`deploy/netcup`](../../deploy/netcup/README.md)).

## API

Read-only, JSON, no authentication: everything it serves is public ledger data. CORS allows any origin unless `INDEXER_CORS_ORIGINS` lists the allowed ones.

The lists come in pages, newest first, by `id`: an integer that counts up in the order the indexer stored the entries (for one grant account, one receipt topic and one request feed and operator, the order of consensus). A payment's `id` is the one of its transfer, so the payments' IDs skip the transfers that are not payments.

- `limit` is the page size, 1 to 1000, default 100.
- `before` asks for the entries with an `id` below it; without it the page is the newest one.
- `next` in the answer is the path of the following page (`/payments?before=101&limit=100`), or `null` on the last one.

A new entry goes on the first page and leaves the later ones as they were, so a client walking the pages misses nothing and sees nothing twice.

The API is described in OpenAPI 3.1 at `GET /openapi.json` ([`internal/server/openapi.json`](./internal/server/openapi.json)) and shown with Swagger UI at `GET /docs`; the bare address redirects there. Live: https://indexer.fluffyliberta.com/docs. A test checks the spec against the code: its paths are served, its schemas list exactly the fields the API writes, and its enums are the states and reasons the store gives.

The answers also carry:

- `receiptTopic` and `receiptWindowSeconds` (payments and receipts), the rules the states were worked out by;
- `requestFeed` (grants), the feed the grants were read from;
- `indexedAt`, the time the answer is complete up to: everything the Mirror Node showed then is in it, except what moved in a finished grant's account after the grant finished. Once a pass that began at least 30 seconds after the grant finished has read that account without failing, it is read only every tenth pass (see "How it reads the ledger"), so a later movement in it can show up to ten passes later than `indexedAt` would say: about ten minutes with the one-minute poll. It is `null` until a pass after a start has read every source as far as it could, and it never goes back. While the request feed waits at a `grant.request` that cannot be decided on yet (see "How it reads the ledger"), it stays just before that request, on every list: a request too young to decide on holds it back by at most 30 seconds, a backlog of more new requests than a pass checks until the backlog is read.

### `GET /payments`

The newest payments out of the grants' accounts, newest first: the payments of the grants `/grants` lists.

`grantId` (optional) lists one grant's payments only, as in `/payments?grantId=grant-bf5599b2d4d33f01`, and `next` keeps it. `400 invalid_grant_id` when it does not match `^[a-z0-9-]{4,40}$`, also when it is given empty (`/payments?grantId=`); an ID no grant has gives an empty list.

An example; the payment is made up, the grant and the payee are on testnet:

```json
{
  "payments": [
    {
      "id": 3,
      "grantId": "grant-bf5599b2d4d33f01",
      "txId": "0.0.7162784-1796402565-237310203",
      "consensusTimestamp": "1796402576.772887104",
      "settledAt": "2026-12-04T16:42:56.772887104Z",
      "payer": "0.0.11728969",
      "payee": "0.0.11716993",
      "asset": "0.0.429274",
      "amount": { "value": "10000", "decimals": 6, "symbol": "USDC" },
      "status": "matched",
      "receipt": { "sequence": 5, "consensusTimestamp": "1796402580.373057825", "postedBy": "0.0.11716993" }
    }
  ],
  "next": "/payments?before=3&limit=1",
  "receiptTopic": "0.0.11730527",
  "receiptWindowSeconds": 300,
  "indexedAt": "2026-12-04T19:22:52.534630805Z"
}
```

- `grantId` is the grant whose account paid, and `payer` that account.
- `txId` is in the Mirror Node form; HashScan takes it as it is. Its account is the facilitator, which paid the fee.
- `amount.value` is an integer string in the asset's smallest unit.
- `receipt` is the receipt that matched, `null` unless `status` is `matched`.

### `GET /payments/{txId}`

One payment, by its transaction ID, with the `usage.receipt` that matched it. It is one of the payments `/payments` lists, worked out by the same rules, so it answers whether a payment has a valid receipt: `matched` says a receipt posted by the payee states the paid amount and came within the receipt window. The auditor (`backend/auditor`) asks it before it runs a call again.

`txId` is in the Mirror Node form, `shard.realm.num-seconds-nanos`: the `txId` of an item of `/payments`, as in `/payments/0.0.7162784-1796402565-237310203`. Leading zeros in the seconds are taken and ignored (`0.0.7162784-0001796402565-237310203` is the same payment), since a `usage.receipt` may write them; the answer's `txId` is without them, as the Mirror Node writes it. The SDK form, `0.0.7162784@1796402565.237310203`, is not taken.

- `400 invalid_tx_id` when the value is not a transaction ID in that form.
- `404 payment_not_found` when no payment `/payments` lists has that transaction ID: no transfer out of a grant's account has it, the transfer is not a payment (a refund, a contribution), or the indexer has not read it yet.

The example is the payment above with its receipt, made up with it:

```json
{
  "payment": {
    "id": 3,
    "grantId": "grant-bf5599b2d4d33f01",
    "txId": "0.0.7162784-1796402565-237310203",
    "consensusTimestamp": "1796402576.772887104",
    "settledAt": "2026-12-04T16:42:56.772887104Z",
    "payer": "0.0.11728969",
    "payee": "0.0.11716993",
    "asset": "0.0.429274",
    "amount": { "value": "10000", "decimals": 6, "symbol": "USDC" },
    "status": "matched",
    "receipt": { "sequence": 5, "consensusTimestamp": "1796402580.373057825", "postedBy": "0.0.11716993" }
  },
  "receiptMessage": {
    "amount": "10000",
    "grantId": "grant-bf5599b2d4d33f01",
    "model": "claude-opus-5-5",
    "modelHash": "1b4f0e9851971998e732078544c96b36c3d01cedf7caa332359d6f1d83567014",
    "provider": "test.providers.probono.eth",
    "reqHash": "60303ae22b998861bce3b28f33eec1be758a213c86c93c076dbe9f558c11c752",
    "resHash": "fd61a03af4f77d870fc21e05e7e80678095c92d808cfb3b5c279ee04c74aca13",
    "seed": 42,
    "tokensIn": 812,
    "tokensOut": 356,
    "txId": "0.0.7162784-1796402565-237310203",
    "type": "usage.receipt",
    "v": 1
  },
  "receiptTopic": "0.0.11730527",
  "receiptWindowSeconds": 300,
  "indexedAt": "2026-12-04T19:22:52.534630805Z"
}
```

- `payment` is the object an item of `/payments` is, field for field.
- `receiptMessage` is the message of the receipt `payment.receipt` points at, byte for byte as posted (shown spread out here), as `/receipts` serves `message`; `null` unless `payment.status` is `matched`. A receipt that is not valid for the payment (not from the payee, another amount, late, a duplicate) is never served here; `/receipts` lists it with its reason.
- `receiptTopic`, `receiptWindowSeconds` and `indexedAt` are as on `/payments`. A `settled` payment may still turn `matched` or `unmatched`; the other two are final while the receipt topic and window stay as they are.

### `GET /receipts`

The newest receipts on the receipt log, newest first. The example is the receipt of the payment above, made up with it:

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
      "amount": "10000",
      "state": "valid",
      "reason": null,
      "message": { "amount": "10000", "model": "claude-opus-5-5", "provider": "test.providers.probono.eth", "...": "..." }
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

### `GET /grants`

The newest grants on the request feed, newest first: every accepted grant, live or finished.

```json
{
  "grants": [
    {
      "id": 2,
      "grantId": "grant-618cd77275eef0b0",
      "account": "0.0.11728979",
      "labAccount": "0.0.11728963",
      "lab": "lab-signer-test.probono.eth",
      "title": "Policy signer network test",
      "specUri": "https://example.org/specs/signer-network-test.md",
      "specHash": "cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc",
      "plan": [
        {
          "provider": "node-1.probono.eth",
          "model": "test-model",
          "calls": 2,
          "unitPrice": { "value": "10000", "decimals": 6, "symbol": "USDC" }
        }
      ],
      "budget": { "value": "20000", "decimals": 6, "symbol": "USDC" },
      "fundBy": 1796390537,
      "spendBy": 1796394137,
      "live": false,
      "request": {
        "sequence": 2,
        "consensusTimestamp": "1796390517.791053722",
        "postedAt": "2026-12-04T13:21:57.791053722Z",
        "postedBy": "0.0.11728963"
      },
      "accountCreation": {
        "txId": "0.0.11700642-1796390511-532265363",
        "consensusTimestamp": "1796390516.179154232",
        "createdAt": "2026-12-04T13:21:56.179154232Z"
      },
      "result": null,
      "closed": null
    }
  ],
  "next": "/grants?before=2&limit=1",
  "requestFeed": "0.0.11726411",
  "indexedAt": "2026-12-05T10:14:03.118402211Z"
}
```

- `grantId`, `account`, `lab`, `title`, `specUri`, `specHash`, `plan`, `budget`, `fundBy` and `spendBy` are the request's. `fundBy` and `spendBy` are Unix seconds, as in the request and the signer.
- `budget.value` and `unitPrice.value` are integer strings in the smallest unit.
- `labAccount` is the lab the creation memo names, the account that posted the request.
- `request` is the `grant.request` on the feed; `accountCreation` is the transaction that created the grant's account, its `txId` in the Mirror Node form.
- `result` and `closed` are the notices that count (`{sequence, consensusTimestamp, postedBy}`), `null` while there is none.
- `live` is `false` once the grant is finished; see "Live and finished".

### `GET /grants/{grantId}`

One grant, by its grant ID: `{"grant": {...}, "requestFeed": "0.0.11726411", "indexedAt": "..."}`, with the grant as in the list. `404 unknown_grant` when the feed has no grant with that ID, also for a request that was refused or not read yet; `400 invalid_grant_id` when the ID does not match `^[a-z0-9-]{4,40}$`.

### `GET /grants/{grantId}/payments`

One grant's payments, newest first: the answer of `/payments?grantId=…`, in pages the same way, with `next` pointing at this path (`/grants/grant-bf5599b2d4d33f01/payments?before=3&limit=1`). A grant with no payments gives an empty list. `404 unknown_grant` and `400 invalid_grant_id` as for `/grants/{grantId}`.

Errors are `{"error": {"message": "...", "code": "..."}}`: `400 invalid_limit`, `400 invalid_before`, `400 invalid_grant_id`, `400 invalid_tx_id`, `404 unknown_grant`, `404 payment_not_found`, `503 store_unavailable`.

### `GET /healthz`

`200` with `ok` while the process serves requests. It does not check the database or the Mirror Node.

The Docker image's `HEALTHCHECK` runs `/indexer healthcheck`, which asks this endpoint on the address in `INDEXER_ADDR` (the loopback when it listens on every interface): the image has no shell or curl. Docker, docker-compose and Coolify show the container as healthy from it.

## How it reads the ledger

- One cursor per source: for a grant's account, the consensus time of the last record read (`transfers:<account>:<asset>`); for the receipt log and the request feed, the sequence number of the last message. The feed's cursor is its own and the operator's (`feed:<topic>:<operator>`), apart from the receipt log's even when both are set to the same topic. Each pass asks the Mirror Node for what came after it, 100 entries at a time.
- A pass reads the request feed first, then the grants' accounts, then the receipt log. A grant accepted in a pass has its account read in the same pass, and a receipt is seldom read before its payment.
- An account is read through the Mirror Node's list of the successful transactions that touch it, of every type, child records included; a record that did not move the account's balance in the asset, such as one that moved only its HBAR, is skipped.
- The accounts of live grants are read in every pass. A finished grant's account is read in every pass too until a pass that began at least 30 seconds (the Mirror Node's lag) after the grant finished has read it without failing, so that a payment or refund made just before the end is in as soon as it would be for a live grant; a read that fails before then is tried again in the next pass. After that it is read in every tenth pass. The first pass after a start reads every account. Little moves in a finished grant's account, but anyone can still send to it; reading all of them every minute would make each pass longer the more grants there have been.
- Every pass ends with a `pass done` line at Info: how long it took (`duration`), how many accounts of live and of finished grants it read (`live_accounts`, `finished_accounts`), and whether every source was read as far as it could be (`complete`). The poll is a plain loop: the next pass starts one interval after the last one ended, so a long pass delays the next one and never overlaps it.
- A page and the new cursor are stored in one database transaction. A transfer is keyed by its account, asset and consensus time (a child record shares its parent's transaction ID), a receipt by its topic and sequence number. A crash between the two leaves nothing half done, and reading a page twice changes nothing: a grant already stored for its grant ID or account, and a notice already stored, are left as they are.
- Before a new `grant.request` is stored, the indexer asks the Mirror Node for its account and the transaction that created it. If the Mirror Node does not answer (a network error, a status other than 200 or 404, a body it cannot read), the cursor stops before that request: what came before it is stored, the read ends with an error, and the next pass asks again.
- A 404 for the account means `no_account`, and an account shown with no record at its creation time means `not_created_by_operator`, but only once the request reached consensus at least 30 seconds before. The account and its creation are two requests, and one Mirror Node cluster may trail another, so for a younger request neither is an answer yet: the read stops before the request the same way, but nothing failed, and the next pass asks again. An ID no account can have (a number past the range the Mirror Node stores, which the schema allows) is `no_account` without asking.
- Anyone can post on the feed, so a pass asks the Mirror Node about at most 100 grant accounts, and asks about each only once. Past that, the read stops before the next request that needs an answer, as for a young one, and the next pass goes on from there: a flood of requests delays grants but cannot keep a pass from ending, nor the grants' accounts and the receipt log from being read after it.
- Before reading the receipt log, the indexer asks the Mirror Node how far it has taken in the ledger (the end of its newest block). Once the log has been read to its end, that time is stored with its cursor. It is what lets a payment be called `unmatched`.
- The database holds ledger facts only. States, which transfers are payments, which notice counts and whether a grant is live are worked out in the queries that read them. With an empty database the indexer reads every source from the start and arrives at the same rows and the same answers.
- A grant's account is read from its creation: its cursor starts one nanosecond before the consensus time of the transaction that created it, since nothing moved in the account before. The Mirror Node searches 60 days at a time and answers each stretch with what it holds and a link to the stretch's end; the cursor moves to that end once it is 30 seconds in the past. Started at the beginning of the Mirror Node's history instead, a new account would take one request per 60 days of it.
- A page the indexer cannot read in full, including a gap in the topic's sequence numbers, is an error and is read again on the next pass. The cursor never moves past an entry that was not understood. A message that is not a valid receipt is not an error: it is skipped.

To read everything again, empty the tables; do not move a cursor back by hand. A receipt read again below an already stored first receipt for the same payment would break the duplicate rule and stop the receipt log at that page.

## Schema and migrations

The schema is a series of [goose](https://github.com/pressly/goose) SQL migrations in [`internal/store/migrations`](./internal/store/migrations), built into the binary. At start the indexer applies the ones the database has not had, in the order of their numbers, and logs them ("migrations applied"). It holds a Postgres advisory lock while it does, so two indexers that start together do not migrate at once; the lock's key is the indexer's own, not goose's default, as other services migrate in the same database on Dokploy. goose keeps the applied versions in the table `goose_db_version`. That table and every other one are created in the connection's current schema, the first on its `search_path`: on Dokploy the login `indexer` has `search_path = indexer` and owns that schema in the shared database `probono`. Its connection pool holds at most 5 connections, as the instance is shared.

`00001_init.sql` creates the tables with `IF NOT EXISTS`, so a database made before goose was added is taken over as it is. `00002_ids.sql` gives payments and receipts an identity column `id` as their primary key, the one the API pages by; the natural keys (`tx_id`, `(topic_id, seq)`) stay unique, which keeps reading a page again harmless. Rows stored before it are numbered by consensus time. `00003_grants.sql` adds `grants` and `grant_notices` for the request feed, each with an `id` the same way (only grants are paged by it so far). A grant is also unique per grant ID and per account on its feed, among the grants of the operator that created its account, which is how the first request for either stays the grant. Taken down, it drops the feed's cursors with the tables, so the feed is read again from its start when they come back.

`00004_transfers.sql` moves payments onto the grants' accounts. It adds `transfers`, every movement of the asset on a grant's account, with an `id` the same way and unique per account, asset and consensus time; payments are picked out of it when they are read. It drops `payments` and the cursors of the accounts they were read from (`transfers:%`), so every grant's account is read again from its creation on the next pass, and nothing read from other accounts is kept. Receipts and grants stay as they are. Taken down, it drops `transfers` with those cursors and brings back an empty `payments` table as it was after `00002`, which the indexer from before fills again from the start.

Going back to an image from before `00004` takes two steps by hand, before that image starts. It reads `payments`, which `00004` dropped, and has no `00004` of its own to take down. First take the database down to `00003` with the goose CLI from this tree:

```sh
go run github.com/pressly/goose/v3/cmd/goose@v3.30.2 -dir internal/store/migrations postgres "$INDEXER_DATABASE_URL" down-to 3
```

Then set `INDEXER_ESCROW_ACCOUNT` again, to the account that image read payments from (`0.0.11669075` on testnet); in Coolify, put its line back in the indexer's compose (see [`deploy/netcup`](../../deploy/netcup/README.md)). The image from before refuses to start without it.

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

Each test works in its own schema and drops it at the end. The receipt and grant tests read the shared fixtures in `packages/shared/fixtures`, and the defs test the shared schemas; they are skipped when the indexer is copied out of the repository.
