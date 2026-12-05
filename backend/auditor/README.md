# Auditor

Checks that providers serve the model they are paid for. Every grant-funded inference call is reported to the auditor. It runs the same request with the same seed on a reference copy of the model, compares the answers, and posts the verdict to the receipt log from its own Hedera account.

- One `audit.result` per payment, `pass` or `fail`, method `rerun-seed-match`.
- A public score per provider, worked out from those messages alone.
- A provider whose score falls below 40 is delisted: one `provider.delisted` on the receipt log, and its status set in the policy signer's name file.
- Messages are defined in [`packages/shared`](../../packages/shared); the auditor imports its Go package for canonical JSON, the hashes, the message types and the topic reader.

Nothing else is wired to it yet: see "Not built yet".

## Request flow

1. A caller (later: the lab's tools) sends `POST /audits` with the payment's transaction ID, the canonical inference request and the answer text exactly as it got it.
2. The auditor asks the indexer for the payment (`GET {AUDITOR_INDEXER_URL}/payments/{txId}`) and takes the receipt the indexer matched to it.
3. It checks the report against the receipt and its registry. A report that fails a check is refused: nothing is posted and no score changes.
4. The audit is stored as `queued` and the caller gets `202`.
5. One worker takes queued audits in the order accepted and runs them one at a time on the reference server.
6. The verdict goes into the outbox as an `audit.result` and is counted in the provider's score. The outbox posts to the receipt log in the order queued.
7. If a `fail` takes the score below 40, a `provider.delisted` is queued right after it and the delisting actions run.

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
    "state": "queued",
    "provider": "open-models.providers.probono.eth",
    "model": "llama3.2:3b",
    "grantId": "grant-bf5599b2d4d33f01",
    "acceptedAt": "2026-12-05T13:07:03.306842125Z",
    "completedAt": null,
    "verdict": null,
    "method": "rerun-seed-match",
    "similarity": null,
    "similarityMetric": "word-levenshtein",
    "runs": [],
    "message": null,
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
| `GET /healthz` | `{"status":"ok","queuedAudits":0,"unpostedMessages":0}` |

The GETs are public and allow any origin. They do not show the request or the answer of an audit: those are the lab's, and are kept only in the data directory.

The body of `POST /audits` has exactly `txId`, `request` and `response`. `request` is the canonical inference request ([`schemas/inference-request.json`](../../packages/shared/schemas/inference-request.json)); anything else is refused. `txId` is in the Mirror Node form; leading zeros in its seconds are dropped, as the indexer does, so `0.0.5-0123-000000001` and `0.0.5-123-000000001` are one audit. The SDK form with `@` is refused.

An audit:

| Field | Meaning |
| --- | --- |
| `state` | `queued` until there is a verdict, then `done`. |
| `verdict` | `pass` or `fail`; `null` while queued. |
| `runs` | The reference runs so far, one or two: `match`, `similarity`, `resHash` of the reference answer. |
| `similarity` | The better of the runs' similarity scores, per mille. See "Similarity". |
| `message` | Where the `audit.result` is: `queued` (in the outbox) or `posted` (on the topic); `null` before the verdict. |
| `referenceFailures`, `lastError` | Tries that gave no verdict because the auditor's side failed, and the last reason. |

A provider:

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

`delisting` is `null` for a listed provider. `message` says where the `provider.delisted` is, `queued` or `posted`. An action's `state` is `pending`, `done` or `failed`; a failed one carries `error` and is tried again.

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
| `409` | `already_audited` | The receipt log already has the auditor's `audit.result` for the payment, but the auditor has no record of the audit (its data directory was replaced). No second result is posted. |
| `412` | `payment_not_indexed` | The payment is not indexed yet, or was not paid from a grant account. `Retry-After: 15`. |
| `503` | `indexer_unavailable` | The indexer cannot be reached, answers 5xx, or answers something the auditor cannot use. |
| `503` | `receipt_topic_mismatch` | The indexer matches receipts on another topic than `AUDITOR_RECEIPT_TOPIC`. A configuration error; it is logged. |
| `412` | `receipt_pending` | The payment is `settled`: no receipt yet. `Retry-After: 15`. |
| `412` | `receipt_missing` | The payment is `unmatched`: no valid receipt came within the window. Final; retrying will not help. |
| `422` | `hash_mismatch` | `request` does not have the receipt's `reqHash`, or `response` its `resHash`. |
| `422` | `receipt_mismatch` | The request's `model` or `seed` is not the receipt's. |
| `422` | `provider_unknown` | The receipt's provider is not in the registry. |
| `422` | `payee_mismatch` | The payment did not go to the registry's account for that provider. This stops anyone from paying themselves and posting a receipt in an honest provider's name. |
| `422` | `model_unknown` | The receipt's `modelHash` is not in the registry. |
| `422` | `model_mismatch` | The registry knows that hash under another model name than the receipt's. |
| `422` | `provider_delisted` | The provider is already delisted. |
| `500` | `internal_error` | The audit could not be stored. |

The `422` refusals give no verdict: a report that does not fit its receipt says nothing about the provider. Other codes: `404 not_found`, `405 method_not_allowed`, `404 audit_not_found`.

## Running an audit

- The reference call is `POST {AUDITOR_REFERENCE_URL}/chat/completions` with `model` (the registry's `reference`), the request's `messages` and `seed`, `temperature: 0`, `max_tokens` (the request's `maxTokens`, never a constant) and `stream: false`. The answer text is `choices[0].message.content`.
- `resHash` of the reference answer equal to the receipt's `resHash` is a `pass`.
- Not equal: the request is run once more. Equal now is a `pass`; still not equal is a `fail`.
- If the reference server cannot be reached, times out or answers something malformed, there is no verdict. The audit stays `queued` and is tried again after 2 s, then 4 s, doubling up to 1 min. A failure on the auditor's side never becomes a `fail`. While one audit waits, later ones are run.
- Runs never overlap: there is one worker.

### Similarity

Every reference run also gets a similarity score, kept in the audit and the log. It is per mille: `1000 - round(1000 * d / max(len(a), len(b)))`, where the two texts are split into words with Go's `strings.Fields` and `d` is the Levenshtein distance between the word lists. Two empty texts score 1000.

The score does not decide the verdict and is not in the `audit.result` message: the schema has no field for it. It sits behind the `compare.Metric` interface so the comparison can change.

## Score

The rule is the exported package [`rating`](./rating/rating.go):

| Constant | Value | Meaning |
| --- | --- | --- |
| `Start` | 60 | A provider with no results. |
| `PassGain` | +1 | Per `pass`. |
| `Max` | 100 | The cap: a pass at 100 changes nothing. |
| `FailLoss` | −20 | Per `fail`. No floor: the score can go below 0. |
| `DelistBelow` | 40 | A score below it delists. 40 itself stays listed. |

A new provider is delisted by its second fail (60, 40, 20); from 80 it takes three.

The score is a pure function of the auditor's own `audit.result` messages for the provider, in topic order. Order matters because of the cap: from 100, a pass and then a fail give 80; a fail and then a pass give 81. Anyone can work the scores out from the topic, and must apply the same rule:

1. Read the receipt log from sequence 1.
2. Keep the `audit.result` messages whose payer is the auditor's account (`AUDITOR_ACCOUNT_ID`). The topic is open; a verdict from any other account counts for nothing.
3. Keep the first per `txId`.
4. Apply them in sequence order.

A provider is delisted once its score has been below 40, and stays delisted whatever comes after. A `provider.delisted` from the auditor's account also delists, without changing the score.

### Rebuild at start

The auditor stores no score. At start it reads the whole receipt log with `shared.ReadTopic`, applies the rule above, then applies the messages in its outbox that the topic does not show yet, in the order they were queued. The outbox posts one message at a time in that order, so the order of the outbox is the order on the topic, and a score after a restart equals the score before it.

- If the topic cannot be read, the auditor does not start.
- A queued message whose `txId` already has a result on the topic is marked posted and not sent.
- A provider that is delisted by its score but has no `provider.delisted` gets one queued: the auditor stopped between the two.
- An audit that was still `queued` on disk although its result was queued gets that verdict; it is not run again.

## Outbox

Every message is written to `AUDITOR_DATA_DIR/outbox` before it is posted, under a key: `audit.result:<txId>` or `provider.delisted:<provider>`. A key keeps its first message for good, posted or not, so there is at most one `audit.result` per payment and one `provider.delisted` per provider, across retries and restarts. Posted messages stay on disk as that record.

Posting follows the provider gateway's outbox: the Hedera transaction ID is saved before it is submitted and reused on a retry, and a new one is made only when the Mirror Node shows the old one failed or it can no longer reach consensus. Unlike the gateway's, this outbox posts strictly in the order queued: a message that cannot be posted holds back the ones behind it.

The data directory is bound to the network, account and topic it was first used with (the file `binding`). With another topic or account the auditor refuses to start: give it a new data directory.

## Delisting

When a `fail` takes a provider below 40:

1. `provider.delisted` is queued, once per provider, with a reason of at most 120 characters such as `score 20 after failed audit 0.0.7162784-1796402565-237310203`.
2. The delisting actions run until each succeeds, with 2 s to 1 min between tries. They are also run at every start for every delisted provider, so each must be safe to repeat.

| Action | When | What it does |
| --- | --- | --- |
| `names-file` | `AUDITOR_NAMES_FILE` is set | Sets `providers[<name>].status` to `"delisted"` in the policy signer's stand-in name file (format in [`provider-resolver.ts`](../policy-signer/src/provider-resolver.ts)). Every other field keeps its value. The file is replaced by a temporary file and a rename; it comes out with two-space indentation and its keys in alphabetical order. A provider the file does not list needs nothing. |

ENS (the `status` record on Sepolia) is not built. It is one more implementation of the `delist.Delister` interface.

A delisted provider stays delisted. There is no way back through the auditor in this version, and no further audit of it is accepted. Audits accepted before the delisting still get their verdicts.

## Registry

A JSON file read at start (`AUDITOR_REGISTRY_FILE`); the auditor does not start if it is malformed, and reports every problem at once. Example: [`registry.example.json`](./registry.example.json).

```json
{
  "models": {
    "<64-hex modelHash>": { "name": "llama3.2:3b", "reference": "llama3.2:3b" }
  },
  "providers": {
    "provider.providers.probono.eth": { "account": "0.0.1234" }
  }
}
```

- `models` is keyed by the `modelHash` receipts carry, 64 lowercase hex characters. `name` is the model name receipts carry; `reference` is the model name sent to the reference server.
- `providers` is keyed by the provider's ENS name as `packages/shared` defines agent names. `account` is the Hedera account it is paid on, `0.0.n`. Two names cannot share an account.

The provider gateway currently writes 64 zeros as `modelHash`. Until it reports a real hash, no receipt passes the model check (`model_unknown`) unless the registry lists the 64 zeros as a model.

## Config

Environment variables; [`.env.example`](./.env.example) explains each. Everything is checked at start and all problems are reported together.

| Variable | Default | |
| --- | --- | --- |
| `AUDITOR_INDEXER_URL` | required | The indexer. |
| `AUDITOR_REFERENCE_URL` | required | The reference server, OpenAI-compatible, e.g. Ollama's `/v1`. |
| `AUDITOR_ACCOUNT_ID` | required | The auditor's own Hedera account: it signs and pays for its messages. |
| `AUDITOR_ACCOUNT_KEY` | required | Its private key. Checked against the Mirror Node at start; never logged. |
| `AUDITOR_RECEIPT_TOPIC` | required | The topic the indexer reads receipts from. On testnet today the scratch topic `0.0.11730527`. |
| `AUDITOR_ADDR` | `127.0.0.1:8082` | Listen address. |
| `AUDITOR_TOKEN` | none | When set, `POST /audits` needs it as a bearer token. |
| `AUDITOR_REFERENCE_KEY` | none | Bearer token for the reference server; never logged. |
| `AUDITOR_REFERENCE_TIMEOUT` | `120s` | One reference run. |
| `AUDITOR_REGISTRY_FILE` | `registry.json` | The registry. |
| `AUDITOR_NETWORK` | `hedera:testnet` | Or `hedera:mainnet`, `hedera:previewnet`. |
| `AUDITOR_MIRROR_URL` | testnet | The Mirror Node. |
| `AUDITOR_DATA_DIR` | `data` | Audits and the outbox. Must survive restarts. |
| `AUDITOR_NAMES_FILE` | none | The policy signer's stand-in name file. |

## Run

```sh
cp .env.example .env                       # fill in
cp registry.example.json registry.json     # list your models and providers
set -a; . ./.env; set +a; go run .
```

With Docker. The image is built from the repository root, because the auditor imports `packages/shared`:

```sh
docker build -f backend/auditor/Dockerfile -t auditor .     # from the repository root
make run                                                    # from this folder: build, run, wait for /healthz
```

`make run` mounts `./registry.json` read-only and keeps the data in the volume `auditor-data`. The image is distroless and runs as uid 65532; its `HEALTHCHECK` is the binary's own `healthcheck` subcommand. To use `AUDITOR_NAMES_FILE` in Docker, mount the file's directory writable for uid 65532, not the file alone: a rename cannot replace a mounted file.

The start reads the whole receipt log before the port opens.

## Tests

```sh
gofmt -l .                      # prints nothing
go vet ./...
go test -race -count=1 ./...    # or: make check
```

Everything runs against stand-ins (`internal/fake`): an indexer and a reference server on `httptest`, and a ledger behind the outbox's interface that also serves its topic as a Mirror Node, so the rebuild goes through the real `shared.ReadTopic`. No test needs a Hedera account, Ollama or Docker. CI: [`.github/workflows/auditor.yml`](../../.github/workflows/auditor.yml).

## Not built yet

- **ENS delisting.** The `status` record on Sepolia is not written; only the name file is.
- **Similarity in the verdict or the score.** It is measured and shown, nothing more. The `audit.result` schema has no field for it.
- **Wiring.** Nothing sends calls to `POST /audits` yet, the local stack does not start the auditor, the indexer does not read `audit.result` or `provider.delisted`, and the platform does not show scores. The auditor is not in `deploy.yml`.
- **The gateway's `modelHash`.** It writes 64 zeros, so receipts fail the model check (see "Registry").
- **The gateway's `maxTokens`.** It does not read the canonical request's `maxTokens` and runs every request with its top tier's limit ([local stack notes](../../deploy/local/README.md#known-mismatches-between-the-parts)). The auditor sends the request's `maxTokens` to the reference server, so the two answers differ in length, and the audit fails, whenever the request's limit is not the gateway's top tier.
- **A way back for a delisted provider.**
- **Clearing the outbox.** Posted messages are kept forever.
- **A live run.** The posting code is the gateway's, adapted; this service itself has not run against testnet or a real model.
