# @probono/tools

The lab agent's side of a purchase: quote a provider node, pay it once over x402 in USDC on Hedera testnet, get the answer and keep a record that proves what was sent and received.

Testnet only. The asset is USDC `0.0.429274` and the facilitator is Blocky402; both come from `@probono/shared` config. The x402 headers and payload shapes follow [`docs/decisions/0001-x402-payer.md`](../../docs/decisions/0001-x402-payer.md) and `@x402/core` 2.33.0.

## Setup

```sh
cd packages/shared && npm install && npm run build
cd ../../agents/tools && npm install
```

## Connecting an agent by pairing

The first way to set an agent up. The agent makes its own key on this machine and a wallet creates its account; no private key leaves the wallet or the machine, and nothing is copied by hand. It works like `gh auth login`:

```sh
npm run probono -- connect --role donor
```

1. `connect` generates an ED25519 key and writes it, DER hex, to `agent-<first 16 hex of the public key>.key` in the agent key folder (`--key-dir`, else `PROBONO_AGENT_KEYS_DIR`, else `~/.probono/agent-keys`) with mode 0600, before anything is sent. A folder inside a git work tree is refused.
2. It opens a pairing on the platform API (`PROBONO_PLATFORM_API_URL`, default `https://probono-platform-api.zlnck.dev`) and prints the link, the code and the fingerprint (the first 16 hex characters of the SHA-256 of the public key), with one warning: continue in the browser only if you started this command yourself and the page shows the same fingerprint.
3. You open the link and connect a wallet. The page shows what will happen, and the wallet signs one transaction that creates and funds an account whose key is "1 of 2: the agent's key or the wallet's key". The wallet's account pays, so it becomes the owner. The platform API checks this on the Mirror Node before it accepts the account (see "Pairings" in [`backend/platform-api`](../../backend/platform-api/README.md#pairings)).
4. `connect` reads the pairing every 3 seconds. When the account is set it checks on the Mirror Node itself that the account's key lets its own key sign alone, and refuses to save anything if it does not (`pairing_key_mismatch`). Then it renames the key file to `<account>.key`, reads the signer's address and policy key from the platform API's `/config`, and writes the connection file.
5. In the same visit you apply for the agent's name with the platform's form. `connect` keeps reading until the name is issued, and writes it into the connection file. It stops at a rejection (`name_rejected`, with the reason), after 15 minutes with no account (`pairing_expired`), or at Ctrl-C. A buyer needs no name, so it stops after the account.

```sh
npm run probono -- connect --status [--role <role>]
```

reads the pairing again, finishes a connection whose account arrived after `connect` stopped, writes a newly issued name into the connection file and prints where things stand. It is safe to run any number of times. `connect` refuses when the role already has a connection file (`already_connected`); `--new` pairs again and keeps the old file as `<role>.<time>.json`.

**The connection file**, `~/.probono/connections/<role>.json` or `PROBONO_CONNECTION_FILE`, mode 0600, holds what pairing produced, never the key itself:

```json
{"role":"donor","accountId":"0.0.11753999","keyFile":"/Users/me/.probono/agent-keys/0.0.11753999.key","ownerAccount":"0.0.11753998","ensName":"kind-donor.donors.probono.eth","platformApiUrl":"https://probono-platform-api.zlnck.dev","policySignerUrl":"https://probono-signer.zlnck.dev","policyKey":"54570ecb…","code":"N2V4-XH4D","pairedAt":"2026-12-06T00:23:26.821Z"}
```

While a pairing waits for its account, `<role>.pending.json` next to it holds the code, the link, the fingerprint and the key file's path.

**Every command and the tools server fall back to it.** When `AGENT_ACCOUNT_ID`, `AGENT_ACCOUNT_KEY` (read from `keyFile`), `AGENT_ENS_NAME`, `POLICY_SIGNER_URL`, `PROBONO_POLICY_KEY` or `PROBONO_PLATFORM_API_URL` is empty, it is taken from the connection file of the configured role: `PROBONO_CONNECTION_FILE` if set, else the file of `AGENT_ROLE`, else the only connection file in `~/.probono/connections` when there is exactly one. A setting that is present always wins, so a setup that sets everything by hand works as before. The file applies only to its own account: when `AGENT_ACCOUNT_ID` is set to another account, the file is ignored completely and nothing is filled from it, not even the platform address, the signer, the policy key or the name. On the command line the owner commands also take an empty `OWNER_ACCOUNT_ID` from the connection's `ownerAccount`, so `owner-check-agent` works with no settings at all; the tools server never reads an owner setting, and `OWNER_ACCOUNT_KEY` is never filled: the owner's key stays in the wallet.

Pairing moves no money from the agent. Each step (`pairing_started`, `account_saved`, `name_saved`, `account_refused`) is a line of the decision log, `AGENT_DECISION_LOG` or `<AGENT_DATA_DIR or ~/.probono/<role>>/decisions.jsonl`.

Planned next: spending from the owner's wallet through a token allowance, so an agent can pay from funds the owner keeps in the wallet instead of from its own account.

### Setting the account by hand

The manual way still works: create the account with `probono owner-create-agent` (see "Owner commands") or any wallet, and set the variables below.

The payer account is read from the repo-root `.env`, using the names already in `.env.example`:

| Variable | Used by | Notes |
| --- | --- | --- |
| `AGENT_ACCOUNT_ID` | `probono call` | The paying account. It must be associated with USDC and hold some. |
| `AGENT_ACCOUNT_KEY` | `probono call` | DER hex (starts with `30` and is longer than 64 hex characters) is used as is. For raw hex, the key type is read from the Mirror Node and must be `ED25519` or `ECDSA_SECP256K1`. Never printed. |
| `PROBONO_RECORDS_DIR` | `probono call` | Where call records go. Default `agents/tools/.records/`, which is git-ignored. |
| `HEDERA_NETWORK` | both | If set, it must be `testnet`. |
| `PROVIDER_ACCOUNT_ID` | test provider, network tests | The payee of the test provider. |

## Command line

```sh
npm run probono -- quote --provider <url> --prompt "Name one prime number." --model <id> --template <id>
npm run probono -- call  --provider <url> --prompt "Name one prime number." --model <id> --template <id> --max-usdc 0.05
npm run probono -- call  --provider <url> --request request.json --max-usdc 0.05
```

`--request` takes a JSON file holding the canonical inference request (`model`, `template`, `messages`, `seed`, `temperature` = 0, `maxTokens`). With `--prompt`, the request is one user message, with `--seed` (default 0) and `--max-tokens` (default 256).

`call` needs `--max-usdc`, the most this call may pay. There is no default. It prints the answer, the amount, the transaction ID, the HashScan link and the record file. A failure prints `error <reason>: <detail>`, plus the transaction ID and HashScan link when money may have moved. Exit codes: 0 success, 1 refused or failed, 2 usage error.

To try it end to end without the Go provider, start the test provider in one terminal and call it from another:

```sh
npm run provider:test -- --port 8090
npm run probono -- call --provider http://127.0.0.1:8090/v1/inference --prompt "Name one prime number." --model stub-model --template chatml --max-usdc 0.01
```

Each call costs 0.01 USDC.

## Library

```ts
import { loadPayerAccount, paidCall, quoteProvider, singleKeyPaymentSigner } from '@probono/tools'

const quote = await quoteProvider(endpoint, request)
const payer = singleKeyPaymentSigner(await loadPayerAccount(process.env))
const result = await paidCall(endpoint, request, payer, { maxAmount: 50_000n })
result.answer, result.transactionId, result.hashscanUrl, result.reqHash, result.resHash
```

- `resolveProvider(target)` turns the caller's provider target into a URL. Today the target is an http(s) URL. Resolving an ENS name will go here, and nothing else needs to change.
- `quoteProvider(endpoint, request)` sends the unpaid request and parses the `PAYMENT-REQUIRED` header (x402 version 2). It takes the entry whose scheme is `exact`, whose network is `hedera:testnet` and whose asset is the configured USDC. It also refuses a malformed amount, `payTo` or time limit, a fee payer other than the configured facilitator's, and any `assetTransferMethod` other than `cryptoTransfer`.
- `PaymentSigner` has one method, `signPayment(quote)`, which returns `{ transactionBytes, transactionId }`. `singleKeyPaymentSigner` builds the USDC transfer with a transaction ID for the facilitator's fee payer, a 120 s validity, `freezeWith(Client.forTestnet())`, and one signature. `grantPaymentSigner` (see "Paying from a grant") asks the policy signer to build and sign, checks the bytes and countersigns. `paidCall` never builds a transaction itself, so it needed no change for that.
- `paidCall(endpoint, request, payer, { maxAmount })` returns the answer text exactly as returned, the transaction ID in Mirror Node form, the HashScan link, the amount, `reqHash`, `resHash`, the token usage and the record path. If the record could not be saved, `recordPath` is undefined and `warning` is a `record_failed` error that carries the transaction ID; the answer is still returned. `maxAmount` is in the asset's smallest units (USDC: 6 decimals) and is required. Pass `signal` to cancel; a cancel after signing ends with `aborted` and the transaction ID.

## Grants: the lab's side

A lab opens a grant, publishes its request and pays for calls out of it. The grant account's key is `policy AND (lab OR refund)` (decision 0001): the policy signer holds the policy and refund keys, the lab holds a lab key made for this grant only.

### Configuration

| Variable | Used by | Notes |
| --- | --- | --- |
| `AGENT_ACCOUNT_ID`, `AGENT_ACCOUNT_KEY` | `open-grant`, `post-request`, `post-result` | The lab's own account. Its ID goes to the signer as `labAccountId`; it pays for and signs the `grant.request` and `grant.result` messages. Never a grant key. |
| `AGENT_ENS_NAME` | `post-request`, `open-grant` without a token | The lab's name, written as `lab` in the request and sent to the signer when `open-grant` signs. With ENS it must be `<label>.labs.probono.eth` and resolve to `AGENT_ACCOUNT_ID`, or every donor's check fails |
| `POLICY_SIGNER_URL` | `open-grant`, `grant-call` | Default `http://localhost:8081` |
| `POLICY_SIGNER_TOKEN` | `open-grant` | Optional. Bearer token for `POST /grants`, never printed. Set, `open-grant` uses it as before and sends no name. Unset, `open-grant` signs `{labGrantKey, labAccountId, labName, requestedAt, nonce}` with `AGENT_ACCOUNT_KEY` (canonical JSON, as payments are signed) and sends it with the public key in `X-Probono-Lab-Key` and `X-Probono-Lab-Signature`; the signer then needs `AGENT_ENS_NAME` to resolve in ENS to `AGENT_ACCOUNT_ID` and the key to be one of that account's keys that may sign alone. |
| `PROBONO_POLICY_KEY` | `open-grant`, `grant-call` | The policy **public** key, raw hex: 64 characters is ED25519, 66 starting `02` or `03` is compressed ECDSA (secp256k1). Anything else is `config_invalid`. The lab's own configuration, never taken from the signer's answer. |
| `PROBONO_GRANT_KEYS_DIR` | all three | Grant key store. Default `agents/tools/.grant-keys/`, git-ignored |
| `PROBONO_NAME_SOURCE` | `post-request`, `grant-call` | `ens` (default) or `file`, see "Names" |
| `SEPOLIA_RPC_URL` | `post-request`, `grant-call` | The Sepolia RPC that ENS names are read through. Unset: `https://ethereum-sepolia-rpc.publicnode.com`. Must be `http` or `https`, or `config_invalid` |
| `PROBONO_NAME_DIRECTORY` | `post-request`, `grant-call` | The stand-in name directory, only with `PROBONO_NAME_SOURCE=file`, see "Names" |
| `REQUEST_FEED_TOPIC_ID` | `post-request`, `post-result` and the donor commands | Overrides the shared config's request feed (the network tests use scratch topics). `0.0.xxxxx` counts as unset. |
| `RECEIPT_LOG_TOPIC_ID` | `check-receipt` | Overrides the shared config's receipt log, the same way |

### Names

Every party is an ENS name under `probono.eth` on Sepolia ([`ens/README.md`](../../ens/README.md)): labs under `labs`, donors under `donors`, providers under `providers`. `NameResolver` (`src/names.ts`) takes a name and the namespace it must sit in, and answers `{ account, status, endpoint?, block? }` or `null`. Where names come from is chosen by `PROBONO_NAME_SOURCE`:

| `PROBONO_NAME_SOURCE` | Reads | Allowed |
| --- | --- | --- |
| `ens` (default, also when unset) | ENS through `@probono/shared/ens`, at one Sepolia block per name, via `SEPOLIA_RPC_URL` or the public RPC | always |
| `file` | the stand-in JSON named by `PROBONO_NAME_DIRECTORY` | only when `REQUEST_FEED_TOPIC_ID` and `RECEIPT_LOG_TOPIC_ID` are both set and neither is one of the shared topics in `@probono/shared` (`0.0.11726411`, `0.0.11726414`) |

Anything else is `config_invalid`: another value, `file` without a directory, `file` on a shared topic, or `PROBONO_NAME_DIRECTORY` set while the source is `ens` (so a leftover path is never silently ignored). The local stack and the tests use `file`, because they create throwaway accounts that no ENS name points at.

**From ENS** (`src/ens-names.ts`):

- A name must be `<label>.<namespace>.probono.eth` in the namespace asked for: the lab's name under `labs`, every provider under `providers`. A name in another namespace, or not a Probono agent name at all, is `null` and is not read.
- `null` also for a name with no valid `hedera.account` record; a name that does not exist reads that way, because every record is unset.
- `status` is `active` or `delisted` exactly as written; anything else is `unknown`.
- `endpoint` is the URL the tools quote and call. `agent-endpoint[openai]` is a base URL (`https://node.example/v1`) and is called at `<base>/chat/completions`; `agent-endpoint[http]` is used as written. When both are set, `openai` wins. A chosen record that is not an `http` or `https` URL counts as no endpoint.
- Reads are strict: only the Universal Resolver's `ResolverNotFound` and `ResolverNotContract` mean "no records". Any other revert (a CCIP gateway's `HttpError`, `ResolverError`, …) is a read failure, `resolver_failed`, never an unset record.
- `block` is the Sepolia block the records were read at.
- Only the configured RPC is asked. If it fails, the lookup throws `resolver_failed` with the reader's message; it is never read as "not found", and it does not fall back to another RPC.
- Nothing is cached: every lookup reads ENS, so a delisting or a changed account counts from the next call.

What uses it:

- `verify-request` resolves `lab` under `labs` and requires its account to be the account that paid for the message, and resolves every plan provider under `providers` and requires `active`. A name that does not resolve fails its check with `<name> does not resolve under <namespace>.probono.eth`; a failed read (`resolver_failed`) is an error, not a failed check.
- `post-request`, `grant-call` and the buyer's named quote and call (`namedQuoteFor`, `namedCallFor`) resolve the provider under `providers`, require `active`, and take its endpoint from the name. A provider with no endpoint record fails with `name_unresolved: <name> has no endpoint record (agent-endpoint), so it cannot be called by name` (or `quoted` when pricing a plan). `grant-call --provider <url>` still overrides the endpoint; the payment still goes only to the account the name resolves to, and the signer checks that again.

**The stand-in file** (`nameDirectoryStandIn`) is read on every lookup, in the policy signer's directory format, so one file can serve both:

```json
{
  "block": 7123456,
  "providers": {
    "node-1.providers.probono.eth": { "account": "0.0.11718303", "status": "active", "endpoints": { "openai": "http://127.0.0.1:8083/v1" } },
    "node-2.providers.probono.eth": { "account": "0.0.11718304", "status": "active", "endpoints": { "http": "http://127.0.0.1:8090/v1/inference" } },
    "lab-a.labs.probono.eth": { "account": "0.0.4004", "status": "active" }
  }
}
```

Labs and donors go in the same `providers` object. The stand-in follows the ENS rules: a name must be `<label>.<namespace>.probono.eth` in the namespace asked for, or it is `null` and the file is not read; `endpoints.openai` is a base URL called at `/chat/completions`, `endpoints.http` is used as written, and `openai` wins when both are set. Any other key under `endpoints`, an endpoint that is not an `http` or `https` URL, or the old single `endpoint` field is `resolver_failed`. A name that is not listed resolves to `null`. A missing or malformed file is `resolver_failed`. Statuses are read as written; anything but `active` and `delisted` is `unknown`.

### Command line

```sh
npm run probono -- open-grant
npm run probono -- post-request --grant <id> --title "Protein folding baseline" \
  --spec-uri https://example.org/spec.md --spec-hash <64 hex> \
  --fund-by <unix s> --spend-by <unix s> --line node-1.probono.eth,llama3.2:3b,40 [--line ...]
npm run probono -- grant-call --grant <id> --provider-name node-1.probono.eth \
  --prompt "Name one prime number." --model llama3.2:3b --template chatml --max-usdc 0.05
```

Each prints what happened, the transaction ID and its HashScan link. `--line` is `<provider>,<model>,<calls>`; the model may contain colons. `grant-call` always resolves `--provider-name`: the name must resolve with status `active` (`name_unresolved`, `provider_not_active` otherwise), and the quote's `payTo` must be the account it resolves to (`quote_invalid`), also when `--provider <url>` overrides the endpoint from the name directory.

### `openGrant`

1. Generates a new ED25519 key and writes it to `<keys dir>/pending-<public key>.json` before anything leaves the machine. The directory is created with mode 0700, the file with 0600 and `wx` (never overwritten).
2. Sends the public key and the lab account to `POST /grants`: with the bearer token when `POLICY_SIGNER_TOKEN` is set, otherwise signed with the lab's account key together with `AGENT_ENS_NAME`, a time and a fresh 16-byte nonce (see `POLICY_SIGNER_TOKEN` above).
3. Reads the new account from the Mirror Node (`GET /api/v1/accounts/<id>`), waiting up to 15 × 2 s for it to appear, and checks its key with `checkGrantKey` from `@probono/shared` against `PROBONO_POLICY_KEY`, and that its lab key is the key just generated.
4. Only then files the key as `<keys dir>/<grantId>.json` (`grantId`, `accountId`, `labAccountId`, `publicKey`, `privateKey` as DER hex; 0600) and removes the pending file.

A failed check is `grant_key_invalid` with the check's reason (`wrong_structure`, `policy_key_mismatch`, …, or a lab key mismatch); an account the Mirror Node never shows is `mirror_error`. Either way the account has already been created, so the error carries the signer's transaction ID and its detail names the grant ID, the account and the pending key file. The key is not filed under the grant, so no other command can use that grant; the pending file stays (0600). `loadGrantKey` refuses a key file that group or others can read.

### `postRequest`

Takes the grant, a title, the specification's URI and hash, both deadlines and plan lines (provider, model, calls). For every line it resolves the provider's name (status `active` required, `provider_not_active` otherwise), quotes its endpoint with the **price probe** and takes the quoted amount as the unit price; the quote's `payTo` must be the account the name resolves to (`quote_invalid` otherwise). The budget is the exact BigInt sum of `calls × unitPrice`. The message is checked with the shared rules (`request_invalid` with the shared reason code) and posted to the request feed from the lab's account.

The price probe is one fixed request per model: template `chatml`, one user message `price`, seed 0, temperature 0, `maxTokens` 256 (`priceProbe` in `src/price-probe.ts`). Lab and donor both quote with it.

**The price rule in this build: a provider charges one price per model, whatever the request size.** `grant.request` carries one `unitPrice` per plan line and no request size, so a unit price is only meaningful under this rule. A provider that prices by output tier (as `backend/provider-gateway` can) must be configured with a single tier per model for grants; otherwise a call larger than the probe is quoted above the plan's unit price and the signer refuses it (`amount_above_unit_price`).

### Paying from a grant

`grantPaymentSigner` is the second `PaymentSigner`. `paidCall` is unchanged; it gets the countersigned transfer and checks it as it checks any payment.

1. It refuses a quote that is not USDC on Hedera testnet, or whose `payTo` is not `providerAccount`, the account the provider's name resolved to (`quote_invalid`).
2. It builds the signer's payment request from the quote (`amount`, `asset`, `payTo`, `feePayer`), the grant, the provider's name and the model, with a fresh `requestId` and `requestedAt` now, and signs its canonical bytes with the grant key (`X-Probono-Signature`).
3. It sends it to `POST /payments`. An unreachable signer or a 5xx answer (JSON or not, for example a proxy's HTML 502) is tried up to three times in all, waiting 1 s and then 2 s, with the same body and signature, so the signer answers the same `requestId` with the same transfer. A 4xx is not retried.
4. A refusal ends with `signer_refused`, whose detail is the signer's reason code (for example `over_budget`). An unreachable signer is `signer_unreachable`; any other error answer is `signer_error`.
5. On approval it checks the bytes (`countersignPayment` in `src/countersign.ts`) and only then signs every node copy with the grant key:

| Check | Reason code |
| --- | --- |
| The bytes are a transaction list whose copies use `signedTransactionBytes` and name a node | `payment_invalid` |
| Every node copy is byte-identical apart from the node account ID, each node once | `node_copies_differ` |
| The fee payer in the transaction ID is the quote's | `fee_payer_mismatch` |
| Every copy equals, byte for byte, the transfer rebuilt from the lab's own request: grant account, payee, token, amount, a 120 s validity, with only the transaction ID and node list taken from the bytes | `transfer_mismatch` |
| The valid start is at most 10 s ahead of this clock | `valid_start_in_future` |
| At least 30 s of validity remain | `validity_too_short` |
| Every copy carries exactly one valid signature by the configured policy key | `policy_signature_missing` |
| … and no other signature | `unexpected_signature` |
| The signer's `transactionId` is the one in the bytes | `payment_invalid` |

These are the checks of `spikes/x402/src/lab-countersign.ts`, re-implemented: the node copies are compared on the raw protobuf, not through the SDK's decoder. As decision 0001 says, they catch a signer that builds the wrong payment; they do not protect the grant from a signer that holds both the policy and refund keys.

`signal` cancels between signer attempts. The grant key never leaves the key store file; refusals name accounts, amounts and reasons, never key material.

## Grants: the donor's side

A donor finds requests on the request feed, checks them and funds them from its own account in USDC.

### Configuration

| Variable | Used by | Notes |
| --- | --- | --- |
| `AGENT_ACCOUNT_ID`, `AGENT_ACCOUNT_KEY` | `fund-grant` | The donor's account: it sends the USDC and posts `grant.funding` |
| `AGENT_ENS_NAME` | `fund-grant` | The donor's name, written as `donor` in `grant.funding` |
| `PROBONO_POLICY_KEY` | `verify-request`, `fund-grant` | The policy public key the donor expects in every grant account, from the donor's own configuration |
| `PROBONO_DONOR_MANDATE` | `verify-request`, `fund-grant` | Path of the mandate file, below. Required. |
| `PROBONO_DONATIONS_PATH` | `verify-request`, `fund-grant` | The local record of what was given. Default `agents/tools/.donations/donations.json`, git-ignored |
| `POLICY_SIGNER_URL`, `REQUEST_FEED_TOPIC_ID` | all three | As for the lab |
| `PROBONO_NAME_SOURCE`, `SEPOLIA_RPC_URL`, `PROBONO_NAME_DIRECTORY` | `verify-request`, `fund-grant` | As for the lab |

The mandate:

```json
{ "maxPerGrantUsdc": "0.05", "maxSharePercent": 50, "totalBudgetUsdc": "1.00" }
```

`maxPerGrantUsdc` is the most this donor gives one grant, `maxSharePercent` the largest share of one grant's budget it covers (a whole number from 1 to 100; the share is rounded down to whole units), and `totalBudgetUsdc` its total across grants. Amounts are USDC strings with at most 6 decimals. A missing file, an unknown field or a malformed value is `config_invalid`.

The donation record (`{"version":1,"donations":[{grantId, account, transactionId, amount, lapsesAt, status, at}]}`, amounts in smallest units, `lapsesAt` the Unix second the transfer's validity ends, `at` ISO 8601, written atomically) is how the limits hold across runs. A gift is written as `pending` before the transfer is sent and stays pending until the Mirror Node gives a definite answer: `SUCCESS` makes it `confirmed`, any other result makes it `failed`, and "not found" makes it `failed` only once five minutes have passed since `lapsesAt` (`PENDING_GRACE_MS`). Only a pending gift can change. Pending and confirmed gifts count against every mandate limit, failed ones do not. A record that cannot be read is `config_invalid`, never an empty record; one that cannot be written is `record_failed`.

Every change to the record, and everything from reading the mandate room to recording the new pending gift, happens while `fund-grant` holds `<record>.lock`, created with `wx`. A second run waits up to 2 s for it and then refuses with `donations_locked`. A lock left by a crashed run is not removed automatically; the error names it.

### Command line

```sh
npm run probono -- list-requests [--after <sequence>]
npm run probono -- verify-request --grant <id>
npm run probono -- fund-grant --grant <id> [--amount <usdc>]
```

### `listRequests`

Reads the request feed after the given sequence number with the shared `readTopic` and keeps the valid `grant.request` messages, each with the account that paid for it. For each it asks the policy signer for the grant's state (`GET /grants/:id`). The signer's answer is validated field by field (grant ID, account, a known state, `accepted` and `spent` as amounts, terms with an amount budget and whole-second deadlines); anything else is `signer_error`. The funding gap is `budget − accepted` when the grant is `open` and the signer holds exactly this message's terms (account, budget, deadlines), otherwise 0. A grant the signer does not know (404) is listed with no state, gap 0 and a note; any other signer failure fails the whole listing, so a failure never looks like an empty feed.

### `verifyRequest`

Returns five named results, each `{ ok, reason }`, plus `passed` (all five) and `allowed`, what the mandate still allows for this grant:

| Check | Passes when |
| --- | --- |
| `labName` | The `lab` name resolves, and to the account that paid for the message |
| `accountKey` | The grant account's key, read from the Mirror Node, is `policy AND (lab OR refund)` with `PROBONO_POLICY_KEY` (`checkGrantKey` from `@probono/shared`) |
| `providers` | Every provider in the plan resolves with status `active` |
| `budget` | The budget equals the BigInt sum of `calls × unitPrice`, and each unit price equals that provider's live quote of the price probe |
| `mandate` | `allowed` is above zero: the smallest of the per-grant limit and the share of this budget (each less what this grant already got) and the total limit (less everything given) |

A name that does not resolve, or an account the Mirror Node answers does not exist, fails the check that needed it. A failure to read is not an answer: when the name directory cannot be read (`resolver_failed`) or the Mirror Node fails, answers with an error or with something malformed (`mirror_error`), `verifyRequest` raises that error instead of returning a failed check. `fund-grant` then refuses with the same error, and the swap commands stop before publishing any `treasury.decision`.

### `fundGrant`

`fundGrant({ grantId, amount? })` takes a grant ID, not a verification: nothing handed in can stand for the checks.

1. Refuses an amount of zero or less (`request_invalid`).
2. Reads the request feed from the start and takes the first `grant.request` for this grant ID (`request_invalid` if there is none). The grant ID is then used for the memo, the `grant.funding` message and, through that request, the account, so they cannot differ.
3. Takes the lock. Settles this grant's pending gifts on the Mirror Node by the rules above, and refuses with `funding_pending`, carrying the gift's transaction ID, while any of them has no definite answer (including when the Mirror Node cannot be read).
4. Runs `verifyRequest` with the current record and refuses unless all five checks pass (`verification_required`, naming each failed check and its reason). A failure to read the name directory or the Mirror Node ends with that error (`resolver_failed`, `mirror_error`), and nothing is recorded.
5. Refuses a grant whose `fundBy` has passed by this clock, or that the signer does not show as `open` with exactly these terms (`grant_not_open`).
6. Reads the gap immediately before sending: the smaller of the signer's gap and `budget − balance`, the grant account's USDC balance read from the Mirror Node. The balance includes any excess, so this never overstates the gap.
7. Sends the smallest of the gap and the mandate's room, or the `--amount` given, refusing an amount above the gap (`over_gap`) or above any of the three limits (`mandate_exceeded`, naming the limit).
   A caller can also pass `limit`, the most this call may give (the agent tools server passes what its session ceiling has left). Without an amount the gift is then the smallest of the gap, the mandate's room and `limit`; with an amount above `limit`, or a `limit` of zero or less, it refuses with `over_max_amount` before anything is read or recorded. The command line passes no limit.
   A caller can also pass `reserve(amount)`. It is called with the chosen amount inside the lock, after every check and before anything is signed or recorded; if it throws, the gift stops there and its error is rethrown unchanged. The agent tools server uses it to hold exactly the gift against its session ceiling.
8. Builds one USDC transfer from the donor to the grant account with the grant ID as memo, a transaction ID generated before the first attempt and a 120 s validity, signs it once, records it as `pending` and releases the lock.
9. Submits the same signed bytes up to three times; `DUPLICATE_TRANSACTION` means an earlier attempt arrived, and a refusal by the network stops the attempts. Hedera refuses a second transaction with the same ID, so a retry can never move the money twice.
10. Polls the Mirror Node every 3 s until the transfer shows or its validity and 15 s have passed. `SUCCESS` with the credit to the grant account marks the gift `confirmed`; another result marks it `failed` and ends with `funding_failed`. Not shown yet ends with `funding_unconfirmed`, naming the last submit error; a Mirror Node that keeps failing ends with `mirror_error`. In both cases the gift stays pending, counts as given, and the next `fund-grant` for this grant settles it first.
11. Only then posts `grant.funding` with the amount, the transfer ID and the five results. If that post fails, the error is `post_failed`; if the record cannot be updated, `record_failed`. Every error after step 8 carries the transfer ID.

## The donor's swap: HBAR for USDC

A donor holds HBAR; grants are funded in USDC. When a verified grant needs USDC the donor does not have, the donor swaps HBAR for USDC on SaucerSwap, in four steps that are each recorded: read the inputs, propose an action with a reason, let a plain function approve or reject it against the donor's fixed limits, and execute only an approved decision. The model chooses; the policy function decides what is allowed; the ledger enforces the price. Testnet only. The route, the pool and what it proves are in [decision 0004](../../docs/decisions/0004-saucerswap.md): V1 router `0.0.19264`, WHBAR `0.0.15058` to USDC `0.0.429274`, through the pair `0.0.11735415` the team created, priced at creation by Hedera's exchange rate.

### Configuration

| Variable | Used by | Notes |
| --- | --- | --- |
| `PROBONO_TREASURY_POLICY` | all three commands | Path of the policy file, below. Required. |
| `PROBONO_SWAPS_PATH` | all three commands | The local swap record. Default `agents/tools/.swaps/swaps.json`, git-ignored |
| `AGENT_ACCOUNT_ID`, `AGENT_ACCOUNT_KEY`, `AGENT_ENS_NAME` | all three commands | The donor: it swaps, and publishes `treasury.decision` and `treasury.swap` to the request feed |
| `PROBONO_DONOR_MANDATE`, `PROBONO_DONATIONS_PATH`, `PROBONO_POLICY_KEY`, `PROBONO_NAME_SOURCE`, `SEPOLIA_RPC_URL`, `PROBONO_NAME_DIRECTORY`, `POLICY_SIGNER_URL`, `REQUEST_FEED_TOPIC_ID` | all three commands | As for `fund-grant`: the requests are listed and verified the same way |

The policy file:

```json
{
  "maxSwapHbar": "25",
  "maxDailyHbar": "50",
  "maxSlippageBps": 100,
  "maxDeviationBps": 800,
  "maxQuoteAgeSeconds": 120,
  "minReserveHbar": "2",
  "verifiedGrantsOnly": true
}
```

HBAR amounts are strings with at most 8 decimals, basis points and seconds whole numbers. Every field is required and no other is allowed; anything else is `config_invalid`. Its hash (`policyHash`) is the SHA-256 of the canonical JSON of these seven fields as written back from the parsed values, so `"25"` and `"25.0"` hash the same.

### Command line

```sh
npm run probono -- swap-quote   [--hbar <amount>]
npm run probono -- swap-propose --action full|partial|wait|skip --hbar <amount> --reason "<one sentence>"
npm run probono -- swap-execute --decision <id>
```

`swap-propose` exits 1 when the proposal is rejected, after the decision is published. Use `--hbar 0` to wait or skip.

### The inputs (`treasuryQuote`)

The donor's HBAR balance (Mirror Node account) and USDC balance; every request on the feed with a gap and a `fundBy` still ahead, each verified with the five checks (`gap`, what the mandate `allowed`, `fundBy`, `passed`); the USDC still needed, `sum over passed requests of min(gap, allowed) − USDC held`; the HBAR the router asks for that amount (`getAmountsIn`); a live quote (`getAmountsOut` on the router through the Mirror Node's `contracts/call`, free) with its time; Hedera's exchange rate from the Mirror Node as the reference; and the HBAR swapped in the last 24 hours. Without `--hbar` the quote is for the HBAR the need takes, or 1 HBAR when nothing is needed.

**The 24-hour total comes from the ledger and the feed, not from memory alone:** the larger of the HBAR in this donor's successful `swapExactETHForTokens` calls to the router in the last 24 hours (Mirror Node `/contracts/<router>/results?from=<donor>`; a row that cannot be read, such as one that is not an object, has no function parameters, an error message that is not text, or a swap whose amount is not a whole number, fails the read with `mirror_error` instead of being skipped) and the `hbarIn` of the `treasury.swap` messages this donor published in that time, plus every swap in the local record that is still pending. A pending swap already on the ledger is counted twice until it is settled, which errs on the side of the limit.

### The policy function (`decideSwap`)

Pure: no network, no clock. It takes the proposal (`action`, `amount` in tinybars, `reason`), the inputs and the policy, and returns `approved` with the minimum output, or `rejected` with the one rule that failed. The rules are checked in this order; the first that fails is the answer:

| Rule | Passes when |
| --- | --- |
| `proposal` | The reason is 1 to 200 characters. A swap (`full`, `partial`) has an amount above 0 and the quote is for exactly that amount. `wait` and `skip` have an amount of 0 and are approved here, with no other rule. |
| `verified_grants` | With `verifiedGrantsOnly`, the USDC still needed for requests that passed all five checks is above 0, and the quoted output is at most that need plus the slippage allowance (`need × maxSlippageBps / 10000`, rounded up), so a full swap can cover the gap after slippage. |
| `quote_age` | The quote is at most `maxQuoteAgeSeconds` old and not dated in the future |
| `max_swap` | The amount is at most `maxSwapHbar` |
| `max_daily` | The 24-hour total plus the amount is at most `maxDailyHbar` |
| `hbar_reserve` | The HBAR balance minus the amount is at least `minReserveHbar` |
| `max_deviation` | The quoted output differs from what Hedera's exchange rate gives for the same HBAR (`hbarIn × cents / (hbars × 10000)` micro-USDC) by at most `maxDeviationBps`, either way. A large swap moves the pool's price, so this rule refuses swaps that are too big for the pool as well as pools that are mispriced. |

An approval carries `minOut = usdcOut × (10000 − maxSlippageBps) / 10000`, rounded down. Nothing else sets the minimum.

### Mirror Node reads in the swap commands

Every Mirror Node read behind `swap-quote`, `swap-propose` and `swap-execute` (the donor's account and key, its USDC balance, the request feed, Hedera's exchange rate, the router's quotes through `contracts/call`, the donor's router calls of the last 24 hours, the verification of each request, and the swap's own transaction) is tried up to three times (`MIRROR_TRIES`), 1 s apart, when it times out (10 s each, `MIRROR_NODE_TIMEOUT_MS`) or cannot connect. An answer, even an error or a malformed one, is not read again. When the last try fails, the error is `mirror_error`, and its detail names the request and the number of tries. Only reads are tried again: nothing signed or published is sent again because of this. Other commands read once, but a feed read that fails is reported as `mirror_error` too.

The request feed was the read that failed in the two-agent proof runs. One quote reads the whole feed twice at the same moment, once for the inputs and once for the list of requests, and with about 30 messages each read normally answers in 30 to 200 ms. On 2026-12-05, one of the two identical reads got no answer before the 10 s limit in 6 of 16 quotes, and in 2 of 6 bursts that repeated them alone after 3 s idle; the other read, sent at the same moment, answered at once. So the swap commands now send one read where two identical ones are in flight at the same time and share its answer (`sharingReads`), and the feed read is tried again like the others. The time limit is unchanged.

### Propose (`proposeSwap`)

Refuses a malformed action, a negative amount or a reason that is empty or longer than 200 characters (`request_invalid`) before anything is read. Otherwise it gathers the inputs with a fresh quote for exactly the proposed amount, runs `decideSwap`, and publishes every outcome, approved or rejected, swap, wait or skip, to the request feed as `treasury.decision`: a new `decisionId` (`swap-` and 16 hex), the donor's name, `policyHash`, `inputsHash` (SHA-256 of the canonical JSON of the inputs, amounts as strings), the quote, `slippageLimit` (the policy's), the action, the amount, the reason, the verdict and, when rejected, `failedRule`. It returns the decision ID, the verdict and the published message.

### Execute (`executeSwap`)

The Mirror Node shows a message a few seconds after consensus, so a decision `swap-propose` has just published may not be on the feed yet. When the decision is not on the first read, `executeSwap` reads the feed again every 2 s (`DECISION_POLL_MS`) for up to 20 s (`DECISION_WAIT_MS`) before refusing with `decision_unknown`; a decision that is on the first read costs no wait. The wait happens before the swap lock is taken, so the lock's 2 s limit does not see it. It does count against `maxQuoteAgeSeconds`, which is checked after it.

Takes only a decision ID. It reads the request feed and refuses, in this order:

| Refusal | When |
| --- | --- |
| `decision_unknown` | No `treasury.decision` with this ID is on the feed |
| `decision_not_ours` | Decisions with this ID exist, but none was paid for by this donor's account |
| `decision_executed` | The local swap record holds this decision, or this donor published a `treasury.swap` for it. Checked before the next ones, so a decision that was executed is reported as executed even after its quote has gone stale. |
| `decision_rejected` | The verdict is `rejected` (or the decision's quote is for another amount than it approves) |
| `decision_not_a_swap` | The action is `wait` or `skip` |
| `policy_changed` | `policyHash` is not the hash of the policy configured now |
| `decision_stale` | The quote is older than `maxQuoteAgeSeconds` |
| `swap_unpublished` | An earlier confirmed swap's `treasury.swap` is not on the feed and could not be published now; carries that swap's transaction ID. Before every swap, confirmed swaps whose message failed are published first, once: one already on the feed is only marked as published. |
| `swap_pending` | An earlier swap has no definite answer from the Mirror Node |
| `swap_limit_exceeded` | Re-checked on fresh ledger state: the amount is above `maxSwapHbar`, the 24-hour total would pass `maxDailyHbar`, or the HBAR left would be under `minReserveHbar` |

All of that after the decision is found, from settling earlier pending swaps to recording the new one, runs while `<swaps record>.lock` is held (`swaps_locked` after 2 s). A caller can pass `reserve(tinybar)`, called with the amount after every check and before signing; if it throws, nothing is signed or recorded and its error is rethrown. The agent tools server holds its HBAR session ceiling through it.

Then it builds one `ContractExecuteTransaction` to the router: `swapExactETHForTokens(minOut, [WHBAR, USDC], donor's EVM address, now + 120 s)` with the approved amount as payable HBAR, a gas limit of 400 000, a transaction ID generated before the first attempt and a 120 s validity. The minimum is computed from the decision's own quote and slippage limit; the caller cannot change it or the amount. The recipient is the account's `evm_address` from the Mirror Node, which for an account with an EVM alias is the alias (decision 0004). It records the swap as `pending`, submits the same signed bytes up to three times (`DUPLICATE_TRANSACTION` means an earlier attempt arrived), and polls the Mirror Node every 3 s until the transaction shows or its validity and 15 s have passed:

- `SUCCESS`: the USDC received is the sum of the credits of USDC to the donor in the transaction's records, the parent and its successful child records (the credit is in a child record). The answer must show at least one such credit and a total of at least the decision's minimum: the router reverts below the minimum, so anything else means the Mirror Node's answer cannot be trusted. That is `mirror_error`, and the swap stays pending until a later read shows a credit at or above the minimum. Otherwise the swap is marked `confirmed` with that amount, and `treasury.swap` is published with the decision ID, the HBAR spent, the USDC the ledger shows, the minimum and the transaction ID.
- Any other result: marked `failed`, `swap_failed`. The router reverts below the minimum (`INSUFFICIENT_OUTPUT_AMOUNT`) and on a passed deadline, so nothing left the account but the fee.
- Not shown in time: `swap_unconfirmed`. The swap stays `pending`, counts against the limits and blocks every further swap (`swap_pending`) until the Mirror Node gives an answer, as a pending gift does. The next `swap-execute` settles it first: `SUCCESS` marks it confirmed and publishes its `treasury.swap`; another result marks it failed; still not found five minutes after its validity ends marks it failed. Executing the same decision again then ends with `decision_executed`, so an unknown outcome never leads to a second swap.

Every error after signing carries the transaction ID; those after which HBAR may have left the account (`swap_unconfirmed`, `post_failed`, `mirror_error`) also carry `amount`, in tinybars.

The swap record (`{"version":1,"swaps":[{decisionId, transactionId, hbarIn, minOut, lapsesAt, status, usdcOut, published, at}]}`, amounts as strings in tinybars or micro-USDC, written atomically; a `confirmed` entry always carries `usdcOut` and a `pending` or `failed` one never does, so a record that breaks this is `config_invalid`) is local; the ledger and the feed are what the limits trust.

## Provider: which open model to serve

A provider earns by serving models: grants pay its gateway per call, in USDC. The provider's side reads the market (which models labs pay for, at what price, and who already serves them), measures what its own machine can run, lets a fixed function decide which open model is the most profitable to serve and at which prices, and reconfigures its own node, made from [`deploy/provider-node`](../../deploy/provider-node). It follows the donor's swap: the agent proposes, a plain function decides from measured numbers and the owner's policy file, and the tools enforce. The same inputs always give the same decision and the same ID. Testnet only.

### Configuration

| Variable | Used by | Notes |
| --- | --- | --- |
| `PROBONO_PROVIDER_POLICY` | all provider commands | Path of the owner's policy file, below. Required. |
| `PROBONO_PROVIDER_DIR` | all provider commands | The provider's data folder: `decisions/`, `serving.json`, `benchmarks.json`. Default `agents/tools/.provider`, git-ignored; the tools server uses `<data>/provider` |
| `PROBONO_INDEXER_URL` | plan, propose | The indexer the market is read from. With names from ENS the default is `https://probono-indexer.zlnck.dev`; with `PROBONO_NAME_SOURCE=file` it is required (`config_invalid` without it), so demand and competitors come from one market |
| `PROBONO_OLLAMA_URL` | plan, propose, apply | The node's Ollama. Default `http://127.0.0.1:11434` |
| `PROBONO_PROVIDER_GATEWAY_URL` | apply, status | The node's own gateway as this machine reaches it. Default `http://127.0.0.1:8093` |
| `PROBONO_PROVIDER_NODE_DIR` | apply | The node folder with `compose.yaml`, `.env` and `state/`. Required to apply |
| `AGENT_ACCOUNT_ID`, `AGENT_ENS_NAME` | all | The provider's account (the gateway's payee, read for earnings) and name (its own gateway is not counted as a competitor) |
| `PROBONO_NAME_SOURCE`, `PROBONO_NAME_DIRECTORY`, `SEPOLIA_RPC_URL` | plan, propose | Where provider names are listed: ENS (`resolveNamespace('providers')`) or the stand-in file |

The policy file ([example](../../deploy/provider-node/provider-policy.example.json)); amounts are USDC strings:

| Field | Default | Meaning |
| --- | --- | --- |
| `costPerHourUsdc` | required | What one hour of this machine costs its owner. The owner's own figure |
| `feePerCallUsdc` | required | The provider's own cost per served call, above all the HBAR fee of posting its receipt. `provider-earnings` prints the observed fee per credit in USDC to set it from, and warns when that is more than 20% above this figure |
| `minUnitPriceUsdc`, `maxUnitPriceUsdc` | required | The lowest and highest price for the reference tier |
| `defaultUnitPriceUsdc` | required | The price for a model nobody has priced yet |
| `undercutBps` | 500 | How far below the cheapest competitor to price |
| `minMarginBps` | 1000 | The least margin over `feePerCallUsdc` a price keeps |
| `lookbackHours` | 24 | The window of market history, 1 to 720 |
| `referenceTierTokens` | 512 | The output tier prices are compared at: 256, 512, 1024, 2048 or 4096 |
| `maxModelGb` | required | The largest model, by download size, this machine may load |
| `maxAnswerSeconds` | 60 | The longest a full answer may take, below the gateway's 75 s upstream timeout |
| `maxInFlight` | 1 | Paid requests served at once, 1 to 64 |
| `settleSeconds` | 4.5 | Time each call spends on payment confirmation |
| `substitutionWeight` | 0.2 | Weight of hinted demand, 0 to 0.5 |
| `minSwitchGainBps` | 2000 | How much better a new model must be before the node switches |
| `maxDecisionAgeSeconds` | 600 | How old a decision may be when it is applied |
| `allowedModels` | every catalog model | Catalog names the owner permits |

An unknown field, a missing required one or a malformed value is `config_invalid`. Its hash is the SHA-256 of the canonical JSON of every field as written back from the parsed values, defaults included.

The catalog, [`provider-catalog.json`](./provider-catalog.json), holds the open models the function may choose: eight instruction models from 1.32 to 4.92 GB, `llama3.2:3b` among them, each with its Ollama tag, download size, parameter count and task classes (`summarise`, `extract`, `classify`, `code`, `reason`, `general`). Every tag and size was read from Ollama's registry manifests when the catalog was written.

### Command line

```sh
npm run probono -- provider-plan     [--json]
npm run probono -- provider-apply    --decision <id>
npm run probono -- provider-earnings [--hours <n>]
```

`provider-plan` prints the ranking and the verdict from live readings and saves nothing (it does refresh the benchmark cache). `provider-apply` applies a decision that `propose_serving` saved; no command saves one.

### The readings

`marketSnapshot`, per allowed catalog model, each figure with its source and the time it was read: `paid`, the valid receipts for the model on the indexer within the lookback; `avgOut`, their mean `tokensOut` (half the reference tier when none carries it); `open`, for every live grant, the plan lines for the model less the valid receipts already paid for each line; `planPrices`, the unit prices of those lines; `competitors`, every other active provider name with an endpoint whose `GET /v1/models` lists the model and whose 402 for the reference tier (asked with `max_tokens`) parses and pays the name's account, each within 5 s (one that does not answer is named as unreachable and not counted); and `hinted`, the open calls of live grants the agent suggests the model could serve. A hint for a grant that is not live or a model outside the allowed catalog is `request_invalid`.

`nodeCapacity`: total memory, the models Ollama has installed and loaded, and for each installed catalog model a speed from a fixed prompt with a fixed 128-token output through `/api/generate`, run twice after a short warm-up that is not counted, keeping the slower, cached by tag for a day. A catalog model that is not installed gets the fastest measured speed scaled by parameter count, marked `estimated`. With no catalog model installed nothing is estimated.

### The decision function (`decideServing`)

Pure: no clock, network or randomness, and all money in integer micro-USDC. For every allowed model: it is feasible if its size is within `maxModelGb` and the largest tier it can write within `maxAnswerSeconds` is at least the reference tier (else `too_large`, `no_benchmark` or `too_slow`). Demand per hour `d = (paid + open + substitutionWeight × hinted) / lookbackHours`; share `s = 1 / (competitors + 1)`; unit price: the cheapest competitor less `undercutBps`, else the median plan price, else `defaultUnitPriceUsdc`, clamped to the min and max, raised to `feePerCallUsdc × (1 + minMarginBps)`; capacity per hour `maxInFlight × 3600 / (avgOut / speed + settleSeconds)`; expected calls `min(capacity, d × s)`; profit per hour `expected × (price − fee) − costPerHour`. The verdict is `idle` (`no_feasible_model`, `no_demand` or `unprofitable`) when no profit is above zero, `keep` (`current_is_best` or `below_switch_gain`) when the node's model is the best or the best is not better by `minSwitchGainBps`, else `serve`, with ties to the smaller model. A `serve` carries the price of every tier up to the top tier (the unit price scaled by tier over the reference tier, rounded up) and `maxInFlight`. Every decision carries the ranking with each model's numbers, the policy hash, the inputs hash and the ID `serve-` plus its first 16 hex characters. The inputs hash covers the figures that enter the decision, not the times they were read, so the same readings give the same ID.

### Propose and apply

`proposeServing` runs both readers and the function and saves `<data>/provider/decisions/<id>.json` (the decision, the time, the hints, the snapshot, the capacity) with `decisions/latest.json` naming the newest. It changes nothing on the node.

`applyServing` is the only step that changes anything. It refuses unless the decision is the newest (`decision_superseded`), its verdict is `serve` (`decision_not_serve`), it is not older than `maxDecisionAgeSeconds` (`decision_stale`) and the policy file still hashes to the decision's (`policy_changed`). Then it pulls the model if it is missing (`model_unavailable`, nothing else touched), benchmarks it and runs the function again with the measured speed (`decision_changed`, nothing touched, if the answer is no longer `serve` for this model), writes the node's `state/prices.json` and `state/gateway.env` atomically, keeping the previous ones, recreates the gateway with `docker compose up -d --force-recreate --wait provider-gateway` (spawned without a shell, in the node folder, with a 10 minute limit), and checks that the gateway lists the model and that an unpaid request for the reference tier gets a 402 with the decided price and the provider's account as payee. If the restart or the check fails, it puts the previous files back and restarts again (on a first application it removes the new files and stops the gateway), and answers `apply_failed` saying whether the rollback worked. On success it records `serving.json`: the model, the prices, the decision, the expected profit, the owner's cost per hour and the time. When the model changed, the answer tells the owner to ask the registry's admin to update the provider's ENS `models` record: until then the market cannot find the model under the name.

### Earnings (`providerEarnings`)

From the Mirror Node, not from the agent's own records. The profit is counted over one window, from the later of the hours asked for and the time the current decision was applied (`serving.json`): the USDC credited to the provider's account and the number of credits, the HBAR fees of the transactions the account paid, converted to USDC at Hedera's exchange rate (the rate and when it was read are in the answer; a rate that cannot be read fails the report), and the owner's declared cost for those hours. Profit is revenue less fees less that cost, beside what the decision expected for the same hours and the observed fee per credit. Credits and fees inside the hours asked for but before the decision are returned apart, as not part of the profit; with nothing applied there is no profit part. Revenue and fees are ledger facts; the cost is the owner's figure. Every USDC credit to the account counts, including one that is not a paid call.

### Limits

- The demand estimate is a rule of thumb: recent paid calls, calls still planned and a discounted forecast, shared equally among providers. It is not a market model.
- On testnet demand is tiny, so `idle` is a common and correct verdict.
- The cost per hour is the owner's own figure. Only revenue and fees are ledger facts.
- A model that is not installed has an estimated speed until it is pulled and measured.
- A new model reaches the market only after the registry's admin updates the provider's ENS `models` record.
- The gateway writes a zero model hash in its receipts today, so the auditor cannot check an open model the agent starts.
- One model at a time, one machine, no detection of a GPU beyond what the model server reports.
- The agent does not stop a node that has become unprofitable; it reports `idle` and leaves the choice to its owner.
- The earnings report counts what the provider's account received since the decision was applied. It cannot tell two gateways on one account apart: on the local stack the node shares its account with the stack's own gateway, so a credit in the window can come from either.

## Applying for a name

An agent can apply for its Probono name itself, before it has one, through the platform API (`backend/platform-api`) at `PROBONO_PLATFORM_API_URL`. Applying moves no money and needs no `AGENT_ENS_NAME`.

| Variable | Used by | Notes |
| --- | --- | --- |
| `PROBONO_PLATFORM_API_URL` | `apply`, `applications`, and the uploads of `publish_request` and `post_result` in the tools server | The platform API's base URL, `http` or `https`, no credentials. Unset: `apply` and `applications` are `config_invalid` |
| `AGENT_ACCOUNT_ID` | `apply`, `applications` | The applicant's account; `applications` lists its applications |
| `AGENT_ACCOUNT_KEY` | `apply` | Signs the application. `applications` does not need it |

```sh
npm run probono -- apply --role lab --label amr-lab --field labName="AMR Lab" --field website=https://amr.example
npm run probono -- apply --role provider --label open-models --endpoint https://models.example/v1 --models llama-3.3-70b
npm run probono -- applications [--id app-0123456789abcdef]
```

`apply` (`buildAgentApplication` in `src/platform.ts`, `applyFor` in `src/operations.ts`) sends the agent form of `POST /applications`: `{ role, form, application, publicKey, signature }`. The form is every `--field` trimmed, plus `label`, `agentAccount` (`--agent-account`, default `AGENT_ACCOUNT_ID`), and for a provider `endpoint` and `models`. `application` is `{ role, ensName, applicantAccount, agentAccount, network: "hedera:testnet", formHash, nonce, issuedAt, expiresAt }`, with `ensName` `<label>.<labs|donors|providers>.probono.eth`, `formHash` `sha256:<hex>` of the canonical JSON of the form (as the platform's web form hashes it), a nonce of 32 lowercase hex characters (any other is `request_invalid`) and `issuedAt` and `expiresAt` in `toISOString` form, 10 minutes apart. `signature` is the account key's signature, in hex, over the canonical JSON bytes of `application`, and `publicKey` is that key in DER hex. A label that is not lowercase letters, digits and inner hyphens, an agent account that is not an account ID, a field named `label` or `agentAccount`, an empty field, or a provider without an `http`/`https` endpoint or without models is `request_invalid` before anything is sent. `applications` reads `GET /applications?account=<AGENT_ACCOUNT_ID>` and prints each application's ID, status, role, name and time, or only the one `--id` names. A refusal by the platform is `platform_error` with its code and detail (`name_taken`, `nonce_reused`, …); a platform that cannot be reached is `platform_unreachable`.

`uploadFor(context, kind, grantId, bytes)` hosts a specification (`kind` `spec`) or a report (`report`) on the platform API for a grant the lab opened: `PUT /specs/<grantId>` or `PUT /reports/<grantId>` with the exact bytes (at most 1 MB, `request_invalid` above that, before anything is sent) and the headers `X-Probono-Account` (`AGENT_ACCOUNT_ID`), `X-Probono-Public-Key` (DER hex), `X-Probono-Timestamp` (Unix seconds) and `X-Probono-Signature`, the account key's signature over the canonical JSON of `{kind, grantId, sha256, timestamp}`. It returns `{url, sha256, bytes}` and refuses with `platform_error` an answer whose `sha256` or `bytes` is not that of the bytes sent, or whose `url` is not `http` or `https`. The tools server uses it in `publish_request` and `post_result`.

## Owner commands

The owner of an agent keeps a stop on the ledger that does not depend on the agent: the agent's account gets the key "1 of 2: the agent's key or the owner's key". The owner's key alone can then empty the account or take the agent's key off it. These four commands are command line only. They are not agent tools, the agent tools server never reads the owner's settings, and `src/cli-owner.test.ts` fails if that changes. The table of what enforces each limit is in [`agents/README.md`](../README.md#spending-controls).

| Variable | Used by | Notes |
| --- | --- | --- |
| `OWNER_ACCOUNT_ID` | all four | The owner's account. Its key on the Mirror Node must be one ED25519 or ECDSA key. |
| `OWNER_ACCOUNT_KEY` | `owner-create-agent`, `owner-withdraw`, `owner-revoke` | The owner's private key, DER or raw hex as for `AGENT_ACCOUNT_KEY`. Never printed. `owner-check-agent` does not need it. |
| `PROBONO_AGENT_KEYS_DIR` | `owner-create-agent` | Where the agent's key file goes when `--key-dir` is not given. Default `~/.probono/agent-keys`. |
| `HEDERA_NETWORK` | all four | If set, it must be `testnet`. |

```sh
npm run probono -- owner-create-agent --hbar <amount> [--usdc] [--key-dir <folder>]
npm run probono -- owner-check-agent  --account <id>
npm run probono -- owner-withdraw     --account <id>
npm run probono -- owner-revoke       --account <id>
```

- `owner-create-agent` generates a new ED25519 agent key and writes it, DER hex, to `agent-<first 16 hex of the public key>.key` in the key folder with mode 0600. It refuses a folder inside a git work tree, before anything is sent. Then it creates an account whose key is a threshold key, 1 of (agent, owner), with the given HBAR as its initial balance, and with `--usdc` associates it with USDC. The owner pays every fee and signs alone. It prints the account ID, both public keys, the key file's path, each transaction, and the settings the agent needs: `AGENT_ACCOUNT_ID` and `AGENT_ACCOUNT_KEY` (the contents of the key file; DER, so the agent's tools do not need to read a key type from the Mirror Node, where a 1-of-2 key shows as `ProtobufEncoded`). It never prints a private key.
- `owner-check-agent` reads the account's key and the owner's key from the Mirror Node and says whether the account's key is exactly 1 of 2 over the owner's key and one other key. It exits 1 otherwise and says why, for example that the key is the owner's key alone after a revoke.
- `owner-withdraw` reads the account's USDC and HBAR balances from the Mirror Node, then moves all the USDC, then all the HBAR, to the owner's account. Each transfer has the owner as payer and carries the owner's signature only. If the USDC transfer does not go through, the HBAR is not moved. The Mirror Node is a few seconds behind the ledger: run it once the agent has stopped, and run it again if anything arrived since.
- `owner-revoke` sets the account's key to the owner's key alone, signed by the owner only. After it the agent's key signs nothing for that account.

A failed network step prints every step with its outcome and transaction ID: `done`, `refused` (the network refused it before consensus: nothing moved), `failed` (it reached consensus with another result: nothing moved but the fee), `unknown` (no answer: look the transaction up) or `not tried`. So the owner can see what moved and what did not.

The agent's own tools work from such an account with the agent's key alone. On testnet, `test/network/owner.test.ts` gives USDC with `fundGrant`'s own transfer builder and posts a `grant.funding` message with `hederaPoster`. Swaps and paid calls from a 1-of-2 account are not tested.

## A fixed job and its report

A lab can be given one fixed research job: a folder with a dataset, two fixed prompts and the specification it publishes. The demo's is [`demo/`](../../demo). Three modules turn its paid calls into a report anyone can open.

**`src/literature-job.ts`**: `loadJob(dir)` reads `job.json` (`title`, `provider`, `model`, `seed`), `dataset.json` (`topic`, `source`, `terms`, `papers[]` of `id` (a versioned arXiv ID), `title`, `authors`, `published` `YYYY-MM-DD`, `link` to the paper's arXiv abstract page, `abstract`), `extraction-prompt.md` (with `{{id}}`, `{{title}}`, `{{abstract}}`), `synthesis-prompt.md` (with `{{count}}`, `{{topic}}`, `{{notes}}`) and `specification.md`, which must name the SHA-256 of the dataset file's bytes. Anything missing or malformed is `config_invalid`. Placeholders are filled in one pass, so text in a value is never read as a placeholder. `jobItems` gives one prompt per paper; `plannedCalls` is papers + 1; `parseExtraction` reads an answer as exactly four non-empty lines labelled `QUESTION:`, `METHOD:`, `FINDING:`, `EVIDENCE:` in that order (blank lines and surrounding spaces ignored) and returns `null` for anything else; `synthesisPrompt` builds the last prompt from the parsed notes. `SYNTHESIS_MAX_CHARS` (14,000) keeps that prompt inside the local model's context, measured at 4,096 tokens.

**`src/report.ts`**: `renderReport({ job, grant, records, attempts })` is a pure function returning one self-contained HTML document: inline style only, no script, font, image or external link but the papers' arXiv pages and HashScan. It holds what the grant was for and what it cost, one evidence row per paper (its ID as a link, its title, the four extracted items, and each payment for it as a HashScan link with its amount and receipt status), the synthesis with its payment, the totals for budget, funded, spent, unspent and returned, and `reportClaim`, the sentence saying what the report shows and does not show. `jobRows` matches records to papers by the exact prompt sent and the job's model; calls are ordered by `paidAt` then transaction ID. A paper without an answer shows why: paid but no answer (the record's reason), refused (the reason code of the last refused attempt with the same prompt hash, from the agent's decision log), or no call made. An answer that does not parse is shown exactly as returned, marked unparsed; nothing is repaired. A payment the signer has not counted, a missing or mismatched receipt, a receipt that could not be checked, and a paid call whose prompt is not one of the job's are shown as such. `reportStatus` decides the claim at the top: today's wording only when every paid call has a counted payment and a matched receipt, every counted payment has a record and the signer had settled (`settled`, given by the caller); otherwise one sentence saying how many paid calls are confirmed and what does not hold. When the signer had not settled or a counted payment has no record, "What it cost" carries an "Incomplete at build time" line. Everything from the dataset or a model is escaped. No timestamp is taken at build time, so the same inputs give the same bytes.

**`src/grant-ledger.ts`**: `readGrantLedger(signerUrl, grantId)` reads the signer's `GET /grants/{id}` into the totals, the plan and the list of payments the report needs (`grantLedgerFor` in the operations). It is separate from `GrantView`, which carries no payments.

**`src/report-files.ts`**: the file layer: `loadRecords`, `writeReport` (`<dir>/<grantId>.html`, returns path, SHA-256 and size), `readReport`, and `writeReportInputs` / `readReportInputs`, which keep the signer state, attempts, transaction IDs, `settled` and the unchecked receipts a report was built from so it can be rebuilt byte for byte later. Reading is strict: a missing or malformed `attempts` or `transactionIds` list is `config_invalid` with the field named. A snapshot written before `settled` existed is read as settled when its ledger holds no reservation. `grantLedgerFrom` refuses an answer without a `payments` list instead of reading it as no payments.

## Operations for agents and the command line

`src/operations.ts` builds every grant command's dependencies from the environment (`ToolsContext`: `env` plus optional `fetch`, `signer`, `post`, `submit` and `readTopic` for tests) and calls the function. The `probono` commands and the agent tools server in [`agents/grant-tools`](../../agents/grant-tools) both go through it, so they read the same settings the same way: `priceOf`, `openGrantFor`, `postRequestFor`, `grantStatusFor`, `waitForFundingFor`, `grantCallFor`, `postResultFor`, `checkReceiptFor`, `listRequestsFor`, `verifyRequestFor`, `fundGrantFor`, `donorStandingFor`, `namedQuoteFor`, `namedCallFor`, `treasuryQuoteFor`, `proposeSwapFor`, `executeSwapFor`, `applyFor` and `applicationsFor`.

- `grantCall(input, deps)` (`src/grant-call.ts`) is what `grant-call` does: resolve the provider's name (status `active`, an endpoint), load the grant key, pay through `grantPaymentSigner` and `paidCall`. It returns the paid call's result with `grantId` and `grantAccount`.
- `waitForFunding(grantId, { grant, timeoutMs, pollMs? })` (`src/grant-status.ts`) reads the grant from the policy signer every `pollMs` (default 5 s) until it leaves `awaiting_request` and `open` or `timeoutMs` has passed, and returns `{ view, settled, waitedMs }`. It never sleeps past the time limit. An unreachable signer is read again until the time limit, then its error is thrown; any other signer error is thrown at once; a time limit that is not a whole number of milliseconds is `request_invalid`.
- `donorStanding(mandate, donations)` (`src/donor-standing.ts`) sums the donation record: confirmed, pending, given (both), what the total budget still allows, and the same per grant. Failed gifts do not count.
- `namedQuoteFor` and `namedCallFor` quote and pay a provider by name from the agent's own account (`singleKeyPaymentSigner`), refusing with `quote_invalid` a quote whose `payTo` is not the account the name resolves to. They back the buyer role.

## Results and receipts

```sh
npm run probono -- post-result --grant <id> --result-uri <uri> --result-hash <64 hex>
npm run probono -- check-receipt --transaction <id> [--after <sequence>]
```

`postResult` posts `grant.result` from the lab's account for a grant whose key the lab holds (`grant_unknown` otherwise); the shared rules check the URI and hash.

`checkReceipt` reads the local call record `<transactionId>.json` (`request_invalid` if there is none, `record_failed` if it is not a complete record), reads the receipt log (`RECEIPT_LOG_TOPIC_ID`, from `--after` + 1) and takes the first `usage.receipt` whose `txId` is the call's transaction. It compares `reqHash`, `resHash` and `amount` with the record and reports `matched`, `mismatched` (naming the fields), `missing`, or `unreadable` when none matched but the log held messages the shared reader could not decode (a receipt among them cannot be ruled out; the count is given), and writes that into the record as `receipt: { status, checkedAt, sequenceNumber, mismatches }`. It is a separate command: it never blocks or fails a paid call. The receipt's sender is not checked against the provider's account; a reader that needs that can compare `payer` with the provider's resolved account.

## What `paidCall` checks before money moves

1. The request must be a valid canonical inference request.
2. The quote must pass the checks above, and its amount must not exceed `maxAmount`.
3. After the payer signs, the bytes are decoded and must match the quote: the transaction ID is the one the payer reported, the fee payer is the quote's, no HBAR moves, and there is exactly one USDC debit and one USDC credit of the quoted amount to `payTo`. At least 30 s of the validity window must remain.

A failure at any step stops the call with nothing sent. This decoding reads the first node copy only, as the SDK does. The byte-for-byte check of every node copy, for bytes built by someone else, is done by the grant payer before it countersigns.

## Never pay twice

One call builds at most one payment. The transaction ID is fixed when the payment is signed, before the first paid request. Every retry sends the same `PAYMENT-SIGNATURE`, unchanged. Hedera refuses a duplicate transaction ID, and a provider serves a retry that carries an already settled transaction ID without charging again.

- A dropped connection, a timeout, a 5xx, a 408, 409, 425 or 429, or a 200 whose body is not a chat completion is retried with the same payment. The default is 4 attempts, with waits of 2 s, 4 s, 6 s. The provider gateway answers 409 `payment_replayed` while the same payment is still in flight (for example after this client timed out and the first attempt is still settling) and serves the stored answer once it is done, so a 409 is not taken as a refusal: if every attempt gets one, the client waits for the Mirror Node as below.
- Any other 3xx or 4xx (including a 402) to a paid request is not retried. The provider's reason in an error names a string `error` field (the facilitator's shape) or the `code` and `message` of an `error` object (the gateway's OpenAI shape). The client asks the Mirror Node once: `SUCCESS` ends with `paid_but_no_answer`; anything else ends at once with `payment_failed`, the transaction ID and the provider's reason.
- When the retries run out, the client polls the Mirror Node every 3 s until the payment's validity window has passed, plus 15 s of grace for Mirror Node lag. Temporary Mirror Node errors do not stop the polling:
  - `SUCCESS` with the expected credit: the money moved. The call ends with `paid_but_no_answer` and the transaction ID.
  - Found with another result: `payment_failed` and the transaction ID.
  - Still not found when the window and grace have passed: `payment_expired` and the transaction ID. No new payment is built; the caller decides whether to start a new call.
- If the final state cannot be determined (the last Mirror Node lookup failed, or the single check after a refusal failed), the call ends with `mirror_error` and the transaction ID, and writes a record with outcome `unknown` that keeps the provider's reason and the Mirror Node error.
- Every error raised after the payer has signed carries the transaction ID. An error that is not a `ToolsError` becomes `aborted` if the caller cancelled, otherwise `unexpected_error`.
- A Mirror Node lookup must return the requested transaction ID (the parent, nonce 0, not scheduled). On `SUCCESS` it must show a credit of exactly the quoted amount (an integer) and token to `payTo`. A 404 counts as "not found" only when its body is the Mirror Node's own `{"_status":{"messages":[{"message":"Not found"}]}}`. Any other answer, another 404, a non-2xx, a body that is not JSON, or a timeout is `mirror_error`.
- Every request is sent with `redirect: 'manual'`, so redirects are never followed and the payment header never leaves the provider's origin. A 3xx status from a provider is `provider_error`, from the Mirror Node `mirror_error`.

Timeouts: 60 s per provider request, 10 s per Mirror Node request.

## Records

Every call that returns an answer, ends in `paid_but_no_answer`, or ends with an unknown final state writes `<transactionId>.json` to the records directory. The file holds the transaction ID, `outcome` (`answered`, `paid_but_no_answer` or `unknown`), provider endpoint, request, answer text, `reqHash`, `resHash`, amount (smallest units, string), asset, `payTo`, `providerReason`, `mirrorError` and `paidAt` (ISO 8601). Without an answer, `answer` and `resHash` are `null`; `providerReason` and `mirrorError` are `null` when they do not apply. It is written to a temporary file first, then renamed. A failure to save never loses the answer: the call still returns it, with a `record_failed` warning, and the CLI prints that warning with the transaction ID. Calls that end in any other error write no record; their transaction ID is in the error.

## Reason codes

Every refusal or failure is a `ToolsError` whose `reason` is one of the codes below. An error raised after this call's own payment or transfer was signed also carries `amount`, in the asset's smallest units: the quoted amount for `paidCall`, the gift for `fundGrant`. An error raised before that carries none, even when it names an earlier transaction (`funding_pending`). Callers that count spending use it to tell what may have moved.

| Code | Meaning |
| --- | --- |
| `request_invalid` | The request is not a canonical inference request, or an option such as `maxAmount` is missing or malformed |
| `endpoint_invalid` | The provider target is not an http(s) URL, or it carries credentials |
| `provider_unreachable` | The provider could not be reached or timed out |
| `provider_error` | The provider answered with something other than the contract: no 402 when unpaid, a redirect, an error status or a malformed answer |
| `quote_invalid` | The 402 is malformed, or its amount, `payTo`, time limit, fee payer or transfer method is unacceptable; also a non-testnet `HEDERA_NETWORK` |
| `network_not_allowed` | The only exact entries are on a network other than Hedera testnet |
| `asset_not_allowed` | The only exact testnet entries are in an asset other than the configured USDC |
| `over_max_amount` | The quote is above `maxAmount`, or a gift is above the `limit` its caller set (or the limit is zero or less) |
| `payment_invalid` | The signed payment does not match the quote, or too little of its validity window remains |
| `payment_failed` | The payment reached consensus with a result other than `SUCCESS`, or the provider refused it and the Mirror Node does not show it |
| `payment_expired` | The payment's validity window passed and the Mirror Node does not show it |
| `paid_but_no_answer` | The payment settled, but no answer came within the retry limit |
| `mirror_error` | A Mirror Node lookup failed or returned something unexpected; after signing, the payment's final state is unknown |
| `payer_invalid` | The payer account or key is missing or invalid |
| `record_failed` | After a paid call, a warning, not a failure: the answer arrived but its record could not be saved. Elsewhere a failure: the donation record could not be written or its lock created, a gift that is no longer pending was to change, or a call record is not a complete record or the receipt check could not be saved |
| `aborted` | The caller cancelled after the payment was signed; carries the transaction ID |
| `unexpected_error` | Something other than the cases above failed after the payment was signed; carries the transaction ID |
| `config_invalid` | A setting the grant commands need is missing or malformed: `PROBONO_POLICY_KEY`, `POLICY_SIGNER_URL`, `AGENT_ENS_NAME` (for `post-request`, and for `open-grant` without `POLICY_SIGNER_TOKEN`) |
| `key_store_failed` | A grant key file could not be written or read, already exists, or is readable by others |
| `grant_unknown` | No grant key is stored for this grant ID, or the ID is not a grant ID |
| `grant_key_invalid` | The grant account's key is not `policy AND (lab OR refund)` with the configured policy key and this grant's lab key |
| `signer_unreachable` | The policy signer could not be reached or timed out |
| `signer_error` | The policy signer answered with an error status or a malformed answer |
| `lab_delisted`, `lab_name_mismatch`, `lab_name_invalid`, `lab_key_not_on_account`, `names_not_from_ens`, `ens_unavailable`, `too_many_open_grants`, `too_many_open_grants_for_lab`, `too_many_grants_for_lab_today` | The policy signer refused `POST /grants` with that code; it is passed through unchanged (a `SignerAnswerError` with the HTTP status), and any other error code stays `signer_error` |
| `platform_unreachable` | The platform API could not be reached or timed out |
| `platform_error` | The platform API answered with an error status or a malformed answer; the detail carries its code |
| `signer_refused` | The policy signer refused the payment; the detail is its reason code |
| `node_copies_differ`, `transfer_mismatch`, `fee_payer_mismatch`, `valid_start_in_future`, `validity_too_short`, `policy_signature_missing`, `unexpected_signature` | A countersigning refusal, see "Paying from a grant" |
| `post_failed` | Posting a message to a topic failed |
| `resolver_failed` | The name directory is not configured, missing or malformed |
| `name_unresolved` | A name does not resolve, or a provider names no endpoint to quote |
| `provider_not_active` | A provider's name resolves with a status other than `active` |
| `verification_required` | The verification `fundGrant` runs did not pass all five checks; the detail names each failed check and its reason |
| `grant_not_open` | The grant's `fundBy` has passed, or the policy signer does not show it as `open` with the verified terms |
| `over_gap` | The grant has no funding gap, or the amount asked for is above it |
| `mandate_exceeded` | The mandate allows nothing more for this grant, or the amount asked for is above one of its limits (named in the detail) |
| `funding_failed` | The funding transfer reached consensus with a result other than `SUCCESS`; carries the transfer ID |
| `funding_unconfirmed` | The Mirror Node does not show this run's funding transfer yet; it stays pending and counts as given; carries the transfer ID |
| `funding_pending` | An earlier gift to this grant has no definite answer yet, so `fund-grant` refuses to give; carries that gift's transaction ID |
| `donations_locked` | Another run holds the donation record's lock |
| `swap_quote_failed` | The router could not be quoted through the Mirror Node (no pool, a revert, or an answer that is not a list of amounts) |
| `decision_unknown`, `decision_not_ours`, `decision_executed`, `decision_rejected`, `decision_not_a_swap`, `policy_changed`, `decision_stale`, `swap_pending`, `swap_limit_exceeded` | An execute refusal, see "Execute" |
| `swap_failed` | The swap reached consensus with a result other than `SUCCESS`; carries the transaction ID |
| `swap_unconfirmed` | The Mirror Node does not show the swap yet; it stays pending and counts as swapped; carries the transaction ID and the amount |
| `swaps_locked` | Another run holds the swap record's lock |
| `swap_unpublished` | An earlier swap settled but its `treasury.swap` could not be published; no new swap until it is; carries that swap's transaction ID |
| `already_connected` | `connect` found a connection file for the role; `--new` pairs again |
| `pairing_expired` | The pairing got no account in 15 minutes |
| `pairing_key_mismatch` | The account the pairing names does not let the agent's key sign alone, or the pairing names another key; nothing was saved |
| `name_rejected` | The application attached to the pairing was rejected; the detail carries the reason |
| `indexer_error` | The indexer could not be read, or answered without its lists |
| `model_server_error` | The node's Ollama did not answer, or a benchmark gave no timing |
| `decision_superseded` | A serving decision that is not the newest one saved |
| `decision_not_serve` | A serving decision whose verdict is `keep` or `idle`: nothing to apply |
| `model_unavailable` | Ollama could not pull the decided model; nothing else on the node changed |
| `decision_changed` | The decided model's measured speed overturns the decision; nothing on the node changed |
| `apply_failed` | The gateway did not come back as decided after the restart; the detail says whether the previous prices were put back |

## Tests

| Command | What it does |
| --- | --- |
| `npm run check` | Type-check, Biome lint, unit tests. Offline. |
| `npm run test:coverage` | Unit tests with coverage |
| `npm run test:network:ens` | Read-only, spends nothing: resolves the live provider names on Sepolia with their accounts, statuses and block, refuses to call `open-models` by name while it has no endpoint record, lists each namespace, fails the lab check for an unadmitted lab (`lab-a.labs.probono.eth`), and with `http://127.0.0.1:1` as the RPC raises `resolver_failed` both directly and from `verify-request`. Uses `SEPOLIA_RPC_URL` from the root `.env`, or the public RPC |
| `npm run test:network` | Runs every file in `test/network`, so it also runs the grant path below and spends what that row lists. `paid-call.test.ts` alone starts the test provider and makes three real 0.01 USDC payments: a `probono call`; a call whose first answer is lost after settlement (same transaction ID on the retry, one debit); and a call whose provider fails after settlement (`paid_but_no_answer`, one payment). Needs `AGENT_ACCOUNT_ID`, `AGENT_ACCOUNT_KEY` and `PROVIDER_ACCOUNT_ID`. |
| `npm run test:network -- test/network/grant-path.test.ts` | Stage 1: the lab's side from the command line, against a policy signer started in the test (from `backend/policy-signer`) with a throwaway policy key, refund key and token, scratch request and receipt topics, a throwaway lab account and payee, and the test provider. Opens a grant, opens a second one with another `PROBONO_POLICY_KEY` (refused, `policy_key_mismatch`), publishes the request, funds it with a plain 0.02 USDC transfer and pays 0.01 USDC for one call from the grant; checks `SUCCESS` on the Mirror Node and the payment as spent in the signer. Stage 2, against the same signer: with a throwaway donor account (5 HBAR and 0.02 USDC from the operator), the lab opens and publishes a second grant, the donor lists, verifies (five passes) and funds it with 0.02 USDC, the grant becomes `active`, `grant.funding` from the donor is on the scratch feed, and a second `fund-grant` is refused because the recorded gift used up the per-grant limit. Stage 3: `grant.result` for the first grant, and `check-receipt` for its paid call, first `missing`, then `matched` after the operator posts a matching `usage.receipt` on the scratch receipt log. In all, from `HEDERA_OPERATOR_ID`: three throwaway accounts (lab 5 HBAR, donor 5 HBAR, payee 0 HBAR), two scratch topics, three grant accounts (about 1.5 HBAR in fees each), 0.04 USDC (0.02 into the first grant, 0.02 to the donor, who gives it to the second grant), and six topic messages; 0.01 USDC is paid to the payee through Blocky402. Writes the IDs to `evidence.json` in a temporary directory and prints its path. |
| `npm run test:network -- test/network/treasury.test.ts` | The donor's swap on testnet with a scratch topic and a throwaway donor (4 HBAR from the operator, associated with USDC; the verified need is given to the test as 0.03 USDC instead of coming from a grant): a quote, an approved proposal to swap 0.5 HBAR, its execution, the swap on the Mirror Node with the USDC the published `treasury.swap` states, a proposal the policy rejects (`verified_grants`) and one to wait, all valid `treasury.decision` messages from the donor on the scratch topic. Returns the USDC and the HBAR left to the operator at the end. Refuses to start if the operator holds less than 320 HBAR. |
| `npm run test:network -- test/network/owner.test.ts` | The owner's stop on testnet. A throwaway owner (8 HBAR and 0.01 USDC from the operator; its key is also written, mode 0600, to the run's temporary folder so a failed run can be cleaned up by hand) runs `owner-create-agent --hbar 3 --usdc` and `owner-check-agent` (1 of 2 on the Mirror Node), gives the agent 0.01 USDC; the agent's key alone sends 0.002 USDC with `fundGrant`'s transfer builder and posts a `grant.funding` on a scratch topic; `owner-withdraw` moves the rest to the owner with two owner-paid, owner-signed transfers; after a 0.5 HBAR refill, `owner-revoke`, then a transfer signed with the agent's key is refused with `INVALID_SIGNATURE` and the same transfer signed with the owner's key succeeds. At the end the owner returns the USDC and both accounts are deleted into the operator. Testnet fees are high: about 6.5 HBAR net (two account creations at about 1.2 to 1.4 HBAR each, two USDC associations at about 1.2 each, a topic at about 0.24). Writes the IDs to `evidence.json` in a temporary directory. |

The test provider (`test/support/test-provider.ts`) follows the provider contract. It answers an unpaid request with a 402, settles through Blocky402, waits until the Mirror Node shows the payment as `SUCCESS`, and only then returns an OpenAI-style chat completion. It serves a retry that carries an already settled transaction ID without settling again. It can drop the connection or return 500 after settlement, to simulate failures.
