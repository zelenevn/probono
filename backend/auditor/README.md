# Auditor

Checks that providers serve the model they are paid for. Every grant-funded inference call is reported to the auditor. The same request is run with the same seed on a reference copy of the model, the answers are compared, and the verdict is posted to the receipt log from the auditor's own Hedera account.

- One `audit.result` per payment, `pass` or `fail`, method `rerun-seed-match`.
- A public score per provider, worked out from those messages alone.
- A provider whose score falls below 40 is delisted: one `provider.delisted` on the receipt log, and its status set in the policy signer's name file.
- Messages are defined in [`packages/shared`](../../packages/shared); the auditor imports its Go package for canonical JSON, the hashes, the message types and the topic reader.

Nothing else is wired to it yet: see "Not built yet".

## Three components

| Component | What it does | What it holds |
| --- | --- | --- |
| `auditor` | The only one with authority. Serves the HTTP API, checks and accepts audits, decides verdicts, keeps the scores, posts to the receipt log, delists. It never calls a model. | The Hedera key, the registry. |
| `auditor-worker` | Runs models, nothing else. One worker per reference server, for the models that server has. Takes jobs for its models from the queue, runs the request, writes back facts. It decides nothing and posts nothing. | The reference server's URL and key, its models file. No Hedera key. |
| `postgres` | The auditor's state and the queue between the two. | Audits, jobs, results, scores, the outbox. |

The marketplace sells several models, each with its own reference server. A new model is a registry entry plus a worker that serves it; the auditor does not change.

Two binaries from one Go module, `cmd/auditor` and `cmd/auditor-worker`, in one image. There is no Redis: the queue is a table.

## Flow

1. A caller (later: the lab's tools) sends `POST /audits` with the payment's transaction ID, the canonical inference request and the answer text exactly as it got it.
2. The auditor asks the indexer for the payment (`GET {AUDITOR_INDEXER_URL}/payments/{txId}`) and takes the receipt the indexer matched to it.
3. It checks the report against the receipt and its registry. A report that fails a check is refused: nothing is stored and no score changes.
4. In one transaction it stores the audit and its job, for the receipt's model hash. The caller gets `202`.
5. A worker that serves that model hash claims the job, runs the request on its reference server, and in one transaction stores the result and marks the job done. The result is facts only: for each run, the hash of the reference answer and its similarity to the provider's answer.
6. The auditor's settle loop takes results in the order they were stored. For each, in one transaction, it works out the verdict, applies the score rule, writes the verdict to the audit and appends the `audit.result` to the outbox. If the score just fell below 40, the same transaction marks the provider delisted, appends `provider.delisted` and creates the delisting actions.
7. The publisher posts outbox rows to the receipt log, strictly in outbox order.

An audit and its job are one write. A verdict, its score and its message are one write. Nothing is ever saved but not queued.

```sh
curl -i http://127.0.0.1:8082/audits \
  -H 'Content-Type: application/json' \
  -H 'Authorization: Bearer <AUDITOR_TOKEN, when set>' \
  -d '{
    "txId": "0.0.7162784-1796402565-237310203",
    "request": {
      "model": "llama3.2:3b", "template": "chatml",
      "messages": [{"role": "user", "content": "Hello"}],
      "seed": 0, "temperature": 0, "maxTokens": 256
    },
    "response": "Hello! How can I help?"
  }'
```

```json
{
  "audit": {
    "txId": "0.0.7162784-1796402565-237310203",
    "state": "accepted",
    "provider": "open-models.providers.probono.eth",
    "model": "llama3.2:3b",
    "modelHash": "f6f6f6f6f6f6f6f6f6f6f6f6f6f6f6f6f6f6f6f6f6f6f6f6f6f6f6f6f6f6f6f6",
    "grantId": "grant-bf5599b2d4d33f01",
    "acceptedAt": "2026-12-05T13:07:03.306842Z",
    "completedAt": null,
    "verdict": null,
    "method": "rerun-seed-match",
    "similarity": null,
    "similarityMetric": null,
    "runs": [],
    "message": null,
    "topicSequence": null,
    "worker": null,
    "referenceFailures": 0,
    "lastError": null
  }
}
```

## API

| Request | Answer |
| --- | --- |
| `POST /audits` | `202` with the new audit; `200` with the existing one when the payment was already accepted. Needs `Authorization: Bearer <AUDITOR_TOKEN>` when the token is set. Body at most 4 MiB. |
| `GET /audits/{txId}` | `200` with the audit; `404 audit_not_found`. |
| `GET /providers` | Every provider of the registry with its score. |
| `GET /models` | Every model of the registry with its queue and its workers. |
| `GET /healthz` | `{"status":"ok","unsettledAudits":0,"unpostedMessages":0}`, plus `"ensAddress":"0x…"` when ENS delisting is on: the address to fund and to grant the role (see "Delisting"). `503 database_unavailable` when Postgres does not answer. |

The GETs are public and allow any origin. They do not show the request or the answer of an audit: those are the lab's. They are kept in the database only and never logged.

The body of `POST /audits` has exactly `txId`, `request` and `response`. `request` is the canonical inference request ([`schemas/inference-request.json`](../../packages/shared/schemas/inference-request.json)); anything else is refused. `txId` is in the Mirror Node form; leading zeros in its seconds are dropped, as the indexer does, so `0.0.5-0123-000000001` and `0.0.5-123-000000001` are one audit. The SDK form with `@` is refused.

### An audit

| `state` | Meaning |
| --- | --- |
| `accepted` | Stored, waiting for a worker. An audit stays here while no worker serves its model: see `GET /models`. |
| `running` | A worker holds the job (`worker` names it), or its result waits the second or so until it is settled. |
| `settled` | The verdict is in; its `audit.result` waits in the outbox. |
| `posted` | The `audit.result` is on the topic. |

| Field | Meaning |
| --- | --- |
| `verdict` | `pass` or `fail`; `null` until settled. |
| `runs` | The reference runs the verdict was worked out from, one or two: `match`, `similarity`, `resHash` of the reference answer. Empty until settled. |
| `similarity`, `similarityMetric` | The better of the runs' similarity scores, per mille, and the metric's name. See "Similarity". |
| `message` | Where the `audit.result` is: `queued` or `posted`; `null` before the verdict. |
| `topicSequence` | The `audit.result`'s sequence number on the topic. `null` until posted. It can stay `null` for a posted message whose number the Mirror Node did not give at the time; the next start fills it in from the topic. |
| `referenceFailures`, `lastError` | Tries that gave no result because a worker's side failed, and the last reason. |

### A provider

```json
{
  "provider": "open-models.providers.probono.eth",
  "account": "0.0.1234",
  "score": 20,
  "passes": 0,
  "fails": 2,
  "delisted": true,
  "delisting": {
    "reason": "score 20 after failed audit 0.0.7162784-1796402565-237310203",
    "message": "posted",
    "actions": [{ "action": "names-file", "state": "done" }]
  }
}
```

`delisting` is `null` for a listed provider. `message` says where the `provider.delisted` is, `queued` or `posted`. An action's `state` is `pending`, `done` or `failed`; a failed one carries `error` and is tried again. The `ens` action also carries `txHash`, its Sepolia transaction, once it has sent one; while that is not mined the action is `pending` and `error` says what it waits for.

### A model

```json
{
  "modelHash": "f6f6f6f6f6f6f6f6f6f6f6f6f6f6f6f6f6f6f6f6f6f6f6f6f6f6f6f6f6f6f6f6",
  "name": "llama3.2:3b",
  "waitingJobs": 3,
  "runningJobs": 0,
  "oldestWaitingSeconds": 412,
  "workerLastSeenAt": null,
  "workers": 0
}
```

| Field | Meaning |
| --- | --- |
| `waitingJobs` | Audits of this model no worker holds. |
| `runningJobs` | Audits a worker holds under a live lease. |
| `oldestWaitingSeconds` | How long the oldest waiting audit has waited since it was accepted; `null` when none waits. |
| `workerLastSeenAt` | When a worker serving this model last wrote its heartbeat; `null` when none ever did. |
| `workers` | Workers serving it that were seen in the last minute. |

A model with waiting jobs and no worker is why its audits stay `accepted`. This model has had no worker at all.

### Errors

Every error has one shape, with a stable `code`:

```json
{ "error": { "code": "receipt_pending", "message": "no receipt yet" } }
```

`POST /audits` checks in this order and answers with the first that fails.

| Status | Code | Meaning |
| --- | --- | --- |
| `401` | `unauthorized` | The token is set and the request does not carry it. |
| `413` | `body_too_large` | The body is over 4 MiB. |
| `400` | `invalid_body` | Not one JSON object with exactly `txId`, `request` and `response`. |
| `400` | `invalid_tx_id` | `txId` is not a transaction ID in the Mirror Node form. |
| `400` | `invalid_request` | `request` is not the canonical inference request. |
| `409` | `already_audited` | The receipt log already has the auditor's `audit.result` for the payment, but the database has no audit for it (the database was replaced). No second result is posted. |
| `412` | `payment_not_indexed` | The payment is not indexed yet, or was not paid from a grant account. `Retry-After: 15`. |
| `503` | `indexer_unavailable` | The indexer cannot be reached, answers 5xx, or answers something the auditor cannot use. |
| `503` | `receipt_topic_mismatch` | The indexer matches receipts on another topic than `AUDITOR_RECEIPT_TOPIC`. A configuration error; it is logged. |
| `412` | `receipt_pending` | The payment is `settled`: no receipt yet. `Retry-After: 15`. |
| `412` | `receipt_missing` | The payment is `unmatched`: no valid receipt came within the window. Final; retrying will not help. |
| `422` | `hash_mismatch` | `request` does not have the receipt's `reqHash`, or `response` its `resHash`. |
| `422` | `receipt_mismatch` | The request's `model` or `seed` is not the receipt's. |
| `422` | `provider_unknown` | The receipt's provider is not in the registry. |
| `422` | `payee_mismatch` | The payment did not go to the registry's account for that provider. This stops anyone from paying themselves and posting a receipt in an honest provider's name. |
| `422` | `model_not_audited` | The receipt's `modelHash` is 64 zeros: a call to a private (vendor) model through the adapter. Those are never audited. |
| `422` | `model_unknown` | Any other `modelHash` that is not in the registry. |
| `422` | `model_mismatch` | The registry knows that hash under another model name than the receipt's. |
| `422` | `provider_delisted` | The provider is already delisted. |
| `500` | `internal_error` | The database could not be read or written. |

The `422` refusals give no verdict: a report that does not fit its receipt says nothing about the provider. Other codes: `404 not_found`, `405 method_not_allowed`, `404 audit_not_found`.

## The queue

The queue is the `jobs` table. Its rules:

- **Claim with a lease.** A worker claims one job in one short statement: the oldest accepted job among its model hashes that is ready and due, or whose lease ran out, with `FOR UPDATE SKIP LOCKED`. It records its worker ID and the end of its lease. No transaction stays open while the model runs. Two workers never get one job.
- **Lease.** `AUDITOR_WORKER_LEASE`, 5 minutes by default. It must be longer than two reference timeouts, the most a job can take; the worker refuses to start otherwise. While the model runs, the worker extends the lease three times per lease. A job whose lease ran out can be claimed again.
- **A result only under the lease.** Storing the result checks that the job is still claimed by this worker. If it is not, the result is dropped: another worker has the job. A worker that finds its lease lost stops the run.
- **At least once.** A job can run twice; that is harmless. A second result for an audit that already has its verdict is marked `ignored` and changes nothing. Settling is idempotent by payment.
- **A reference failure is never a verdict.** When the reference server cannot be reached, times out or answers something malformed, the worker gives the job back with a backoff of 2 s, 4 s, doubling up to 1 min, and counts the attempt. It keeps trying; from the third failure on it logs at ERROR. The audit stays without a verdict. The next try starts with a first run again.
- **One job at a time per worker**, so runs on one reference server never overlap. Several workers, on different servers or on two servers with the same model, run side by side.
- **A stopping worker** gives its job back at once, without counting an attempt.
- **Polling.** Workers, the settle loop and the publisher look at their tables once a second when idle. There is no `LISTEN/NOTIFY`.

### What a worker runs

`POST {AUDITOR_WORKER_REFERENCE_URL}/chat/completions` with `model` (the worker's name for the model hash, from its models file), the request's `messages` and `seed`, `temperature: 0`, `max_tokens` (the request's `maxTokens`, never a constant) and `stream: false`. The answer text is `choices[0].message.content`.

One run. If the hash of the reference answer is not the receipt's `resHash`, a second run. Then the result is stored.

### Similarity

Every reference run also gets a similarity score. It is per mille: `1000 - round(1000 * d / max(len(a), len(b)))`, where the two texts are split into words with Go's `strings.Fields` and `d` is the Levenshtein distance between the word lists. Two empty texts score 1000.

The score does not decide the verdict and is not in the `audit.result` message: the schema has no field for it. The worker computes it behind the `compare.Metric` interface, so the comparison can change.

## Verdict and score

The auditor decides, from the facts: `pass` when any run's hash equals the receipt's `resHash`, else `fail`. The worker reports no verdict and no "match" flag; the auditor compares the hashes itself.

The score rule is the exported package [`rating`](./rating/rating.go):

| Constant | Value | Meaning |
| --- | --- | --- |
| `Start` | 60 | A provider with no results. |
| `PassGain` | +1 | Per `pass`. |
| `Max` | 100 | The cap: a pass at 100 changes nothing. |
| `FailLoss` | −20 | Per `fail`. No floor: the score can go below 0. |
| `DelistBelow` | 40 | A score below it delists. 40 itself stays listed. |

A new provider is delisted by its second fail (60, 40, 20); from 80 it takes three.

The score is a pure function of the auditor's own `audit.result` messages for the provider, in topic order. Order matters because of the cap: from 100, a pass and then a fail give 80; a fail and then a pass give 81. The order on the topic is the order of the outbox, which is the order the one settle loop settles results in. Parallel workers do not change that: the order results are stored in may differ from the order audits were accepted in, and the score follows the first.

Anyone can work the scores out from the topic, and must apply the same rule:

1. Read the receipt log from sequence 1.
2. Keep the `audit.result` messages whose payer is the auditor's account (`AUDITOR_ACCOUNT_ID`). The topic is open; a verdict from any other account counts for nothing.
3. Keep the first per `txId`.
4. Apply them in sequence order.

A provider is delisted once its score has been below 40, and stays delisted whatever comes after. A `provider.delisted` from the auditor's account also delists, without changing the score.

## One auditor, and its start

The settle loop and the publisher must run in one process at a time: two would post in two orders. The auditor takes a Postgres advisory lock at start and keeps it on one connection. A second auditor on the same database refuses to start. If the connection that holds the lock is lost, the auditor stops.

At start the auditor, in this order:

1. connects, takes the lock and applies the migrations it has not had;
2. checks the binding: the database is tied to the network, account and topic it was first used with, and the auditor refuses to start on any other. A new topic or account needs a new database;
3. reads the whole receipt log with `shared.ReadTopic`. If it cannot be read, the auditor does not start;
4. writes the registry's providers into the `providers` table. A provider that is no longer in the file keeps its row and its history;
5. reconciles, in one transaction:
   - its own `audit.result` and `provider.delisted` messages that the outbox does not have are imported as posted rows. After a replaced database, "once per payment" and the scores survive;
   - a queued row the topic already shows is marked posted, with its sequence number, and is not posted again;
   - every provider's score is worked out again: the topic's messages in order, then the outbox rows the topic does not show, in outbox order. The result is stored. If it differs from what the database held, a warning is logged with both values and the recomputed one is kept: the topic is the public truth;
   - a provider the replay delists gets its `provider.delisted` queued if it has none, and its delisting actions;
6. starts the publisher, the settle loop and the delisting actions, then the HTTP server.

## Outbox and posting

Every message is a row of the `outbox` table before it is posted, under a key: `audit.result:<txId>` or `provider.delisted:<provider>`. The key is unique and keeps its first message for good, so there is at most one `audit.result` per payment and one `provider.delisted` per provider, across retries and restarts. Posted rows stay as that record.

The publisher posts the first row that is not posted, and nothing behind it until that one is on the topic. The Hedera transaction ID is saved in the row before it is submitted and reused on a retry; a new one is made only when the Mirror Node shows the old one failed or it can no longer reach consensus. A message that cannot be posted holds back the rest, with 2 s to 1 min between tries.

## Delisting

When a `fail` takes a provider below 40, the settle transaction:

1. marks the provider delisted;
2. appends `provider.delisted`, once per provider, with a reason of at most 120 characters such as `score 20 after failed audit 0.0.7162784-1796402565-237310203`;
3. creates one row per configured delisting action.

The actions then run until each succeeds, with 2 s to 1 min between tries (the ENS action: up to 5 min).

| Action | When | What it does |
| --- | --- | --- |
| `names-file` | `AUDITOR_NAMES_FILE` is set | Sets `providers[<name>].status` to `"delisted"` in the policy signer's stand-in name file (format in [`provider-resolver.ts`](../policy-signer/src/provider-resolver.ts)). Every other field keeps its value. The file is replaced by a temporary file and a rename; it comes out with two-space indentation and its keys in alphabetical order. A provider the file does not list needs nothing. |

| `ens` | `AUDITOR_ENS_PRIVATE_KEY` is set | Sets the text record `status` to `delisted` on the provider's ENS name on Ethereum Sepolia, in a transaction signed with the auditor's own key. Nothing else is written: the label stays in `agent-index`. |

The names file stays a file: it is the signer's. Without `AUDITOR_ENS_PRIVATE_KEY` there is no ENS action: a delisting then reaches the receipt topic and the names file only.

### The ENS action

It follows the write procedure of [`docs/decisions/0002-ens-v2-records.md`](../../docs/decisions/0002-ens-v2-records.md), as the TypeScript registrar does ([`ens-registrar.ts`](../../packages/shared/scripts/ens-registrar.ts)). One try:

1. Read `status` of the name through the Universal Resolver. If it reads `delisted`, the action is done and nothing is sent.
2. If the action's row holds a transaction hash, look that transaction up; send nothing new while it may still be mined.
3. Find the resolver the name uses now with the Universal Resolver's `findResolver`, and check that it is a contract. No resolver address is in the code or the config; only the Universal Resolver's is (`AUDITOR_ENS_UNIVERSAL_RESOLVER`, default viem 2.58.8's `sepolia` value).
4. Simulate `setText(bytes name, string key, string value)` (selector `0xc7279f88`, the name DNS-encoded) as an `eth_call` from the auditor's address. A revert with the custom error `0x4b27a133` is reported as `missing role`, with the auditor's address, the role and the resolver.
5. Estimate the gas and set the limit to twice the estimate. Check that the balance covers it; if not, the error says `no funds` and names the address.
6. Sign for chain ID 11155111 only, save the transaction hash in the action's row, then send.
7. Wait for the receipt, read `status` back at the transaction's block, and only then call the action done.

A transaction that is sent and not mined leaves the action `pending` with a note, without counting a failure; it is looked up again on the next try, also after a restart. A reverted transaction, one the node refused, and one the RPC has not known for 15 minutes are forgotten, and the next try may send another. Every failure (the RPC down, no funds, missing role, a revert, a read-back that does not say `delisted`) leaves the action `failed` with the reason in `GET /providers` and is retried, from 2 s up to 5 min apart, for as long as it takes.

**What the operator does.** The auditor logs the address of its key once at start (`ens delisting is on`) and shows it as `ensAddress` in `GET /healthz`. That address needs:

- Sepolia ETH for gas. One `setText` used about 100,000 gas in the spike; the auditor wants the balance to cover twice the estimate at twice the current gas price.
- The role to set text records on the resolver of `providers.probono.eth` (today `0xDc976B182674c836472a8b5cf9E7381115CC0dA6`, a `PermissionedResolver`), granted by the name's operator `0xA166AB3eA874981B6758D110F7640aDa73974824`. The missing-role revert is `EACUnauthorizedAccountRoles(resource, roleBitmap, account)` and its `roleBitmap` for this call is `0x10`; the auditor's error repeats it. Which function of the deployed resolver grants it for the `status` record alone is still open (see the decision's note on T24).

The auditor refuses to start when the RPC answers another chain ID than Sepolia's 11155111. When the RPC does not answer at start, it starts and the action retries. The key is in no log line and no error; the RPC URL is logged by its host only, since a hosted RPC keeps its API key in the path.

A delisted provider stays delisted. There is no way back through the auditor in this version, and no further audit of it is accepted. Audits accepted before the delisting still get their verdicts.

## Schema

Goose SQL migrations in [`internal/store/migrations`](./internal/store/migrations), embedded in the binary. Only the auditor applies them, under an advisory lock whose key is the auditor's own, not goose's default, as other services migrate in the same database on Dokploy. They and goose's table `goose_db_version` are created in the connection's current schema, the first on its `search_path`: on Dokploy the login `auditor`, which the worker uses too, has `search_path = auditor` and owns that schema in the shared database `probono`. The auditor's connection pool and each worker's hold at most 5 connections each, as the instance is shared; the auditor keeps one of its five for its lock. A worker checks the schema version it needs: it waits up to two minutes for an auditor to migrate, and fails at once on a schema newer than itself.

| Table | Holds |
| --- | --- |
| `binding` | One row: the network, account and topic the database belongs to. |
| `providers` | Name, account, whether it is in the registry, score, passes, fails, delisted and why. |
| `audits` | One row per accepted audit, in the order accepted: transaction ID, provider, payee, model, model hash, the request, the answer, the receipt and its `resHash`, state, verdict, similarity, the runs, times. |
| `jobs` | One row per audit, written with it: model hash, state (`ready`, `claimed`, `done`), claimed by, lease end, attempts, last error, due time. |
| `results` | What a worker found, in the order stored: the runs' hashes and similarities, the worker, whether it was settled or ignored. |
| `outbox` | Every message of the auditor in posting order: unique key, message bytes, the attempt's transaction ID, failed tries, posted time, topic sequence number, whether it was imported from the topic. |
| `delisting_actions` | One row per provider and action: state, error, attempts, due time, and the hash and time of the transaction it has sent, for an action that sends one. |
| `workers` | The heartbeat of every worker: its ID, its model hashes, when it was last seen. |

A worker writes only to `jobs`, `results` and `workers`.

## Registry and models file

**The auditor's registry**, a JSON file read at start (`AUDITOR_REGISTRY_FILE`). The auditor does not start if it is malformed, and reports every problem at once. Example: [`registry.example.json`](./registry.example.json).

```json
{
  "models": {
    "<64-hex hash of the weights>": { "name": "llama3.2:3b" }
  },
  "providers": {
    "open-models.providers.probono.eth": { "account": "0.0.1234" }
  }
}
```

The registry holds two things: the real weights hashes of the open models on sale, and the providers' ENS names with their Hedera accounts.

- `models` is keyed by the hash of the model's weights, 64 lowercase hex characters. It is the same value the provider's gateway must write as `modelHash` into its receipts for that model: a receipt is matched to a model by it. `name` is the model name receipts carry. A file that still has `reference` on a model is refused: that name is the worker's now.
- The hash of 64 zeros is refused, in the registry and in a worker's models file. It is what the adapter to private (vendor) models writes into its receipts, having no weights to hash. Those calls are never audited (`422 model_not_audited`), and the zero hash cannot be registered as a model.
- `providers` is keyed by the provider's ENS name, `<label>.providers.probono.eth`, as `packages/shared` defines agent names. It is the name the ENS delisting writes to. `account` is the Hedera account it is paid on, `0.0.n`. Two names cannot share an account.

**A worker's models file** (`AUDITOR_WORKER_MODELS_FILE`): the model hashes its reference server has, and what each is called there. Example: [`worker-models.example.json`](./worker-models.example.json).

```json
{
  "<64-hex modelHash>": { "reference": "llama3.2:3b" }
}
```

The provider gateway currently writes 64 zeros as `modelHash` for every model. Until it writes the real hash of each open model, its receipts are refused as `model_not_audited`.

### Adding a model

1. Add its hash and name to the auditor's registry and restart the auditor. Audits of it are now accepted; they wait as `accepted`.
2. Start a worker whose reference server has the model, with the hash in its models file. It can be a new worker for a new server, or a restart of an existing worker with one more line in its file.
3. `GET /models` shows the model with its worker and its queue draining.

## Config

Environment variables. Everything is checked at start and all problems are reported together.

**Auditor**, [`.env.example`](./.env.example):

| Variable | Default | |
| --- | --- | --- |
| `AUDITOR_DATABASE_URL` | required | Its Postgres. |
| `AUDITOR_INDEXER_URL` | required | The indexer. |
| `AUDITOR_ACCOUNT_ID` | required | The auditor's own Hedera account: it signs and pays for its messages. |
| `AUDITOR_ACCOUNT_KEY` | required | Its private key. Checked against the Mirror Node at start; never logged. |
| `AUDITOR_RECEIPT_TOPIC` | required | The topic the indexer reads receipts from. On testnet today the scratch topic `0.0.11730527`. |
| `AUDITOR_ADDR` | `127.0.0.1:8082` | Listen address. |
| `AUDITOR_TOKEN` | none | When set, `POST /audits` needs it as a bearer token. |
| `AUDITOR_REGISTRY_FILE` | `registry.json` | The registry. |
| `AUDITOR_NETWORK` | `hedera:testnet` | Or `hedera:mainnet`, `hedera:previewnet`. |
| `AUDITOR_MIRROR_URL` | testnet | The Mirror Node. |
| `AUDITOR_NAMES_FILE` | none | The policy signer's stand-in name file. |
| `AUDITOR_ENS_PRIVATE_KEY` | none | The key the auditor writes delistings to ENS with: 64 hex characters, with or without `0x`. Unset: no ENS action. Never logged. |
| `AUDITOR_ENS_RPC_URL` | `https://ethereum-sepolia-rpc.publicnode.com` | An Ethereum Sepolia JSON-RPC, http or https. The default is the public RPC `packages/shared` reads through. |
| `AUDITOR_ENS_UNIVERSAL_RESOLVER` | `0xeEeEEEeE14D718C2B47D9923Deab1335E144EeEe` | The Universal Resolver every resolver is found through. |

`AUDITOR_REFERENCE_URL`, `AUDITOR_REFERENCE_KEY`, `AUDITOR_REFERENCE_TIMEOUT` and `AUDITOR_DATA_DIR` are gone. The auditor refuses to start while one of them is set, and names the setting that replaced it.

**Worker**, [`.env.worker.example`](./.env.worker.example):

| Variable | Default | |
| --- | --- | --- |
| `AUDITOR_WORKER_DATABASE_URL` | required | The auditor's Postgres. |
| `AUDITOR_WORKER_REFERENCE_URL` | required | The reference server, OpenAI-compatible, e.g. Ollama's `/v1`. |
| `AUDITOR_WORKER_MODELS_FILE` | required | The models that server has. |
| `AUDITOR_WORKER_ID` | host name plus a random suffix | The worker's name in the queue and in `GET /models`. Two running workers must not share one. |
| `AUDITOR_WORKER_REFERENCE_KEY` | none | Bearer token for the reference server; never logged. |
| `AUDITOR_WORKER_REFERENCE_TIMEOUT` | `120s` | One reference run. |
| `AUDITOR_WORKER_LEASE` | `5m` | Must be longer than two reference timeouts. |
| `AUDITOR_WORKER_ADDR` | none | Where the worker serves `/healthz`. Unset: it serves none. |

A worker is given none of the auditor's settings. In particular it never gets `AUDITOR_ACCOUNT_KEY` or `AUDITOR_ENS_PRIVATE_KEY`: that is why the two have separate env files.

## Run

With Docker, all three components:

```sh
cp .env.example .env                                # the auditor's settings
cp .env.worker.example .env.worker                  # the worker's settings
cp registry.example.json registry.json              # models and providers
cp worker-models.example.json worker-models.json    # what the reference server has
make run                                            # docker compose up -d --build, then wait for /healthz
```

[`docker-compose.yml`](./docker-compose.yml) starts `postgres` (17, on `127.0.0.1:5433`), `auditor` and `auditor-worker`. The image is built from the repository root, because the auditor imports `packages/shared`:

```sh
docker build -f backend/auditor/Dockerfile -t auditor .     # from the repository root
```

The image is distroless, runs as uid 65532 and holds both binaries: `/auditor` is the entrypoint, `/auditor-worker` is run with `--entrypoint /auditor-worker`. Each has its own `healthcheck` subcommand; the image's `HEALTHCHECK` is the auditor's, and the compose file sets the worker's. `/auditor migrate` applies the migrations under the auditor's lock and exits, with only `AUDITOR_DATABASE_URL` set: it binds nothing and serves nothing, so a database can be prepared and filled before any auditor serves on it.

To use `AUDITOR_NAMES_FILE` in Docker, mount the file's directory writable for uid 65532, not the file alone: a rename cannot replace a mounted file.

With `go run`, against the compose database:

```sh
make db                                                          # only postgres
set -a; . ./.env; set +a; go run ./cmd/auditor                   # one terminal
set -a; . ./.env.worker; set +a; go run ./cmd/auditor-worker     # another
```

The auditor reads the whole receipt log before its port opens. Start the auditor first: it migrates, and a worker waits for that.

## Tests

```sh
gofmt -l .                      # prints nothing
go vet ./...
make db                         # the compose postgres
AUDITOR_TEST_DATABASE_URL=postgres://auditor:auditor@127.0.0.1:5433/auditor go test -race -count=1 ./...
```

or `make check`. The store, worker, server and end-to-end tests run against a real Postgres, each test in a schema of its own, and are skipped when `AUDITOR_TEST_DATABASE_URL` is not set. Everything else is a stand-in (`internal/fake`): an indexer and a reference server on `httptest`, and a ledger behind the publisher's interface that also serves its topic as a Mirror Node, so the reconciliation goes through the real `shared.ReadTopic`. The ENS action runs against a scripted JSON-RPC server. No test needs a Hedera account, Ollama or Docker, and no test sends an Ethereum transaction. CI ([`.github/workflows/auditor.yml`](../../.github/workflows/auditor.yml)) runs them with a Postgres service.

One test reads the live chain and is skipped unless asked for:

```sh
AUDITOR_TEST_SEPOLIA_RPC_URL=https://ethereum-sepolia-rpc.publicnode.com go test -count=1 -run TestLiveSepolia -v ./internal/ens
```

It finds the resolver of `retired-node.providers.probono.eth` through the Universal Resolver, reads the two test providers' `status`, and simulates the delisting write from the operator's address (passes) and from a throwaway address (reverts with `0x4b27a133`). It is read-only: its key is made on the spot, and its HTTP client refuses any `eth_send` call.

## Not built yet

- **ENS delisting, live.** The write is built and tested against a scripted chain and simulated on Sepolia; no transaction has been sent yet. The auditor's address needs ETH and the role first (see "The ENS action").
- **Similarity in the verdict or the score.** It is measured and shown, nothing more. The `audit.result` schema has no field for it.
- **Wiring.** Nothing sends calls to `POST /audits` yet, the local stack does not start the auditor, the indexer does not read `audit.result` or `provider.delisted`, and the platform does not show scores. The auditor is not in `deploy.yml`.
- **The gateway's `modelHash`.** It writes 64 zeros for every model, so its receipts are refused as `model_not_audited` (see "Registry and models file").
- **The gateway's `maxTokens`.** It does not read the canonical request's `maxTokens` and runs every request with its top tier's limit ([local stack notes](../../deploy/local/README.md#known-mismatches-between-the-parts)). The worker sends the request's `maxTokens` to the reference server, so the two answers differ in length, and the audit fails, whenever the request's limit is not the gateway's top tier.
- **A way back for a delisted provider.**
- **`LISTEN/NOTIFY`.** The loops poll once a second.
- **Cleaning up.** Posted outbox rows, settled audits with the lab's text, and the rows of workers that are gone are kept forever.
- **Database roles.** The worker connects with the same database user as the auditor. A role limited to `jobs`, `results`, `workers` and reading `audits` would make "a worker writes only facts" a rule of the database, not only of the code.
- **A live run.** Nothing here has run against testnet, a real model or Docker: the compose file and the Dockerfile are written, not run.
