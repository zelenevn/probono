# @probono/shared

One definition of every message on Probono's two HCS topics, for TypeScript and Go: JSON Schemas, types, validation, posting (TypeScript), reading through the Mirror Node, canonical JSON and the request/response hashes.

The JSON files are the source of truth. Both languages read the same `schemas/`, `config/`, `fixtures/` and `vectors/`.

| Folder | What it holds |
| --- | --- |
| `schemas/messages/<type>.json` | One JSON Schema (2020-12) per message type |
| `schemas/defs.json` | Shared definitions: amount, time, hash, account, agent name, transaction ID, IDs |
| `schemas/inference-request.json` | The canonical inference request |
| `config/probono.json` | Network, Mirror Node URL, topic IDs, USDC token, facilitator, ENS namespace (`ens`) |
| `fixtures/<type>/valid/*.json` | Messages that must pass |
| `fixtures/<type>/invalid/<reason_code>/*.json` | Messages that must fail with exactly that reason code |
| `fixtures/expected-canonical.json` | Canonical string and hash of every valid fixture, generated; Go checks against it |
| `vectors/canonical.json` | Canonical JSON, `reqHash` and `resHash` test vectors |
| `vectors/wire.json` | Raw message bytes and the reason code a reader must give them |
| `vectors/size-limit.json` | A message of exactly 1024 canonical bytes and one of 1025 |

## Topics (testnet)

| Topic | ID | Memo |
| --- | --- | --- |
| Request feed | [`0.0.11726411`](https://hashscan.io/testnet/topic/0.0.11726411) | `probono:requests:v1` |
| Receipt log | [`0.0.11726414`](https://hashscan.io/testnet/topic/0.0.11726414) | `probono:receipts:v1` |

Both have no admin key and no submit key: anyone can post, nobody can change or delete the log. Because anyone can post, every reader must expect junk.

Request feed: `grant.request`, `treasury.decision`, `treasury.swap`, `grant.funding`, `grant.result`, `grant.closed`.
Receipt log: `policy.decision`, `usage.receipt`, `audit.result`, `provider.delisted`.

## TypeScript

Node 22.18 or later. Build once, then depend on the folder:

```sh
cd packages/shared && npm install && npm run build
```

```json
"dependencies": { "@probono/shared": "file:../../packages/shared" }
```

`@probono/shared` runs in Node and in the browser. `@probono/shared/hedera` holds `postMessage` and needs `@hiero-ledger/sdk` 2.90.1 next to it. `@probono/shared/ens` reads agents from ENS on Sepolia and brings viem 2.58.8; the `.` and `./browser` entries never load viem (a test bundles both and checks).

A web app that only needs the message types and the config should import `@probono/shared/browser`. It exports `config` and types only, so the bundle has no Ajv and no `new Function`:

```ts
import { config, type GrantRequest, type Message } from '@probono/shared/browser'
```

Importing `config` from `@probono/shared` instead pulls Ajv (about 260 KB) into the bundle, because the main entry compiles the validators when it loads.

Post a message:

```ts
import { config, type GrantResult } from '@probono/shared'
import { postMessage } from '@probono/shared/hedera'

const message: GrantResult = {
  v: 1,
  type: 'grant.result',
  grantId: 'protein-fold-01',
  resultUri: 'https://example.org/results/protein-fold-01.json',
  resultHash: '…64 hex…',
}
const { txId, sequenceNumber } = await postMessage(client, config.topics.requests.id, message)
```

`postMessage` validates, serialises canonically, refuses anything above 1024 bytes and submits in one chunk. It throws a `MessageError` (with `reason` and `detail`) before touching the network if the message is invalid. `txId` is in the Mirror Node form.

Read a topic:

```ts
import { config, readTopic } from '@probono/shared'

const { messages, rejected, nextSequence } = await readTopic({
  topicId: config.topics.receipts.id,
  fromSequence: 1,
})
for (const { sequenceNumber, consensusTimestamp, payer, message } of messages) {
  if (message.type === 'usage.receipt') console.log(payer, message.amount)
}
```

`readTopic` pages through `/api/v1/topics/<id>/messages` in ascending order until `links.next` is null. Each request times out after `MIRROR_NODE_TIMEOUT_MS` (10 seconds); pass `timeoutMs` to change it, and `signal` to cancel the whole read. Invalid messages go to `rejected` with their reason code; they never throw. A failed request, a non-2xx status, a body of the wrong shape, an entry from another topic or a gap in sequence numbers throws `MirrorNodeError`: a failed read never looks like an empty topic. Pass `nextSequence` as `fromSequence` to continue later.

Other exports:

- Validation: `validateMessage(value)`, `decodeMessage(bytes)`, `encodeMessage(message)`, `checkBudget(request)`, `isMessageType(value)`, `MAX_MESSAGE_BYTES`, `MessageError`, `reasonCodes`.
- Canonical JSON and hashes: `canonicalize(value)`, `canonicalBytes(value)`, `CanonicalError`, `canonicalRequest(request)`, `reqHash(request)`, `resHash(output)`, `InvalidRequestError`, `sha256Hex(data)`.
- Mirror Node: `MIRROR_NODE_TIMEOUT_MS`, `MirrorNodeError`.
- Grant accounts: `checkGrantKey(mirrorKey, policyPublicKeyHex)`, pure, decodes the `ProtobufEncoded` key the Mirror Node reports for an account and answers `{ ok: true, keys: { policy, lab, refund } }` or `{ ok: false, reason, detail }` with reason `malformed_key`, `wrong_structure` (anything but `policy AND (lab OR refund)`), `duplicate_keys` or `policy_key_mismatch`. Used by the policy signer, the lab tools and the donor tools; the test fixture `test/fixtures/mirror-keys.json` holds two keys read from testnet.
- IDs: `toMirrorTxId`, `toSdkTxId`, `entityIdPattern`.
- Config and schemas: `config`, `messageTypes`, `messageSchemas`, `defsSchema`, `inferenceRequestSchema`, `configSchema`, `configDocument`.
- Types: one per message (`GrantRequest`, `UsageReceipt`, …), `GrantKeyCheck`, `GrantKeyMember`, `GrantKeyRefusal`, `SimpleKeyType`, the union `Message`, `MessageByType`, `MessageType`, `ReasonCode`, `ValidationResult`, `Config`, `TopicConfig`, `ReadTopicOptions`, `TopicRead`, `TopicMessage`, `RejectedTopicMessage`, `InferenceRequest`, `ChatMessage`.

The validator uses Ajv, which compiles schemas with `new Function`. That works in Node and browsers but not in Cloudflare Workers or under a CSP without `unsafe-eval`.

## ENS

`@probono/shared/ens` resolves Probono agents (`<label>.<namespace>.probono.eth`) through the Universal Resolver of viem's `sepolia` chain. Settings come from `config.ens`: chain ID, parent `probono.eth`, the operator address, namespaces `labs`, `donors`, `providers`, the index record `agent-index` and the endpoint protocols `openai`, `http`. No resolver or registry address is stored.

```ts
import { createEnsReader, providerResolver } from '@probono/shared/ens'

const reader = createEnsReader({ rpcUrl: process.env.SEPOLIA_RPC_URL })
const agent = await reader.resolveAgent('open-models.providers.probono.eth')
// { name, account, status: 'active' | 'delisted' | 'unknown', endpoints, endpoint, models,
//   context, block: bigint, readAt: 'block' | 'head' }
const providers = await reader.resolveNamespace('providers') // agent-index + every agent, one block

// For the policy signer: (name) => { account, status, block: number } | null
const resolve = providerResolver(reader, { mapError: (e) => new MyError(e.message) })
```

- `createEnsReader({ rpcUrl?, client? })` → `blockNumber()`, `listAgents(namespace, { blockNumber? })`, `resolveAgent(name, { blockNumber? })`, `resolveNamespace(namespace, { blockNumber? })`, `readRecords(name, keys, { blockNumber? })`. Without `client` it builds a viem client on `rpcUrl` with `https://ethereum-sepolia-rpc.publicnode.com` as the fallback.
- Every read is pinned to one block. If the RPC has pruned it (`isMissingState`), the read is repeated at the head and `readAt` is `head`.
- Names are normalised and must be a namespace name or `<label>.<namespace>.probono.eth`, otherwise `EnsNameError`. Unset records are `null`; an account not shaped `0.0.123` is `null`; RPC and transport failures throw `EnsReadError`.
- `providerResolver` answers `null` for names outside `providers` and for agents with no valid `hedera.account`.
- Helpers: `parseAgentName`, `parseIndex`, `formatIndex`, `namespaceName`, `agentKeys`, `recordKeys`, `endpointKey`, `createSepoliaClient`, `PUBLIC_SEPOLIA_RPC`.

The registrar (`npm run ens -- list|show|admit|update|delist|remove …`, with `--dry-run` and `--unsigned` for writes) is documented in [`ens/README.md`](../../ens/README.md#write-records-admit-update-delist-or-remove-an-agent). It needs `ENS_ADMIN_PRIVATE_KEY` in the repo-root `.env` only to send.

## Go

Module `github.com/zelenevn/probono/packages/shared`, package `shared`. Until the repo has a `go.work`, point at it with a `replace`:

```
require github.com/zelenevn/probono/packages/shared v0.0.0
replace github.com/zelenevn/probono/packages/shared => ../../packages/shared
```

```go
config, _ := shared.LoadConfig()
read, err := shared.ReadTopic(ctx, shared.ReadOptions{
	TopicID:      config.Topics.Receipts.ID,
	FromSequence: 1,
})
if err != nil {
	return err
}
for _, m := range read.Messages {
	if receipt, ok := m.Message.(shared.UsageReceipt); ok {
		fmt.Println(m.Payer, receipt.Amount)
	}
}
```

`ReadTopic` follows the same rules as in TypeScript and returns `*shared.MirrorNodeError` on any failed or malformed response. Each request times out after `DefaultMirrorNodeTimeout` (10 seconds); set `ReadOptions.Timeout` to change it, and cancel `ctx` to stop the whole read. It uses plain HTTP; there is no Hedera SDK dependency and no Go post helper.

Other exports:

- Functions: `LoadConfig`, `ValidateValue`, `DecodeMessage`, `EncodeMessage`, `CheckBudget`, `MessageTypes`, `Canonicalize`, `CanonicalRequestJSON`, `ReqHash`, `ReqHashJSON`, `ResHash`, `SHA256Hex`, `ToMirrorTxID`, `ToSDKTxID`.
- Constants and variables: `MaxMessageBytes`, `DefaultMirrorNodeTimeout`, `ReasonCodes` and one `ReasonCode` constant per code (`TooLarge`, …, `DeadlineOrder`, `NotCanonical`), `ErrInvalidRequest`, `ErrNotCanonicalizable`.
- Types: one struct per message, the `Message` interface, `Config`, `ReadOptions`, `TopicRead`, `TopicMessage`, `RejectedTopicMessage`, `InferenceRequest`, `ValidationError`, `MirrorNodeError`.

Validation errors are `*shared.ValidationError` with `Reason` and `Detail`. Optional fields are pointers; `GrantClosed` encodes a nil `Refunds` as `[]`.

## Who wrote a message

The Mirror Node field `payer_account_id` identifies the sender: it is the account that paid for, and signed, the `ConsensusSubmitMessage` transaction. Both readers return it as `payer`. It was checked against a live testnet response (where `chunk_info.initial_transaction_id.account_id` carried the same value) and in the round-trip test, where it equals the posting operator. Nothing inside a message body says who wrote it; trust `payer`, not the body.

## Conventions

| Kind | Rule |
| --- | --- |
| Envelope | `v` is the integer `1`, `type` is the message type. No other wrapper. |
| Unknown fields | Rejected (`additionalProperties: false`) |
| Size | At most 1024 bytes of canonical UTF-8. Large content goes behind a URI plus a hash. |
| Serialisation | Canonical JSON (RFC 8785). On the wire the bytes must be exactly the canonical form. |
| Amount | String, non-negative integer in the smallest unit, `^(0\|[1-9][0-9]{0,18})$`. USDC has 6 decimals, HBAR amounts are tinybars. Never a JSON number. |
| Integer | At most 2^53 − 1 (9007199254740991), so JavaScript and Go agree |
| Time | Integer Unix seconds, UTC |
| Hash | SHA-256, 64 lowercase hex characters, no prefix |
| Account | `^0\.0\.[1-9][0-9]*$` |
| Agent name | ENS name, lowercase ASCII labels ending in `.eth`, at most 80 characters |
| Transaction ID | Mirror Node form `0.0.7162784-1796375473-285836711` (nanoseconds always 9 digits). Convert with `toMirrorTxId` / `toSdkTxId`. |
| `grantId`, `decisionId` | `^[a-z0-9-]{4,40}$` |
| Free text | At least one character, at most the stated length |

Rules beyond JSON Schema, both in `grant.request`: `budget` must equal the sum of `calls × unitPrice` over the plan, computed with BigInt / `math/big`; and `fundBy` must not be after `spendBy` (equal is allowed).

Conditional fields: `treasury.decision.failedRule` is required when `verdict` is `rejected` and absent when `approved`. `policy.decision.txId` is required when `approved`, `reason` when refused, each absent otherwise, and `resolvedAccount` implies `ensBlock`.

## Reason codes

Checks run in this order, the same in both languages; the first failure is reported. Steps 1, 2 and 11 run only when reading raw bytes.

| Step | Code | Meaning |
| --- | --- | --- |
| 1 | `too_large` | More than 1024 raw bytes |
| 2 | `invalid_json` | Not UTF-8, not JSON, a byte order mark, or data after the JSON value |
| 3 | `not_an_object` | The JSON value is not an object |
| 4 | `unsupported_version` | `v` is missing or not `1` |
| 5 | `unknown_type` | `type` is missing or not a known message type |
| 6 | `schema_violation` | The message does not match its schema |
| 7 | `not_canonical` | A string cannot be canonicalised (lone surrogate, invalid UTF-8) |
| 8 | `budget_mismatch` | `grant.request` budget is not the sum of its plan |
| 9 | `deadline_order` | `grant.request` `fundBy` is after `spendBy` |
| 10 | `too_large` | The canonical form is more than 1024 bytes |
| 11 | `not_canonical` | The bytes are not the canonical JSON of the message |

`validateMessage` / `ValidateValue` (and `encodeMessage` / `EncodeMessage`) check a parsed value: steps 3 to 10. `decodeMessage` / `DecodeMessage` check raw bytes: all eleven.

## Hashing

Canonical JSON is RFC 8785 restricted to our data: objects, arrays, strings, integers and booleans. `null`, fractions and integers beyond ±(2^53 − 1) are rejected before hashing. Numbers are read the way JavaScript reads them (`1.0` and `1e2` are the integers 1 and 100). Keys are sorted by UTF-16 code units. Strings are emitted as raw UTF-8, escaping only `"`, `\` and control characters below U+0020 (`\b \f \n \r \t` short, the rest as `\u00xx`). `<`, `>`, `&`, U+2028 and U+2029 stay raw, which Go's `encoding/json` does not do, so never hash `json.Marshal` output directly.

The canonical inference request:

| Field | Type |
| --- | --- |
| `model` | string |
| `template` | string, the chat template identifier chosen by the provider node's owner |
| `messages` | array of `{ role, content }`, both strings |
| `seed` | integer |
| `temperature` | the integer `0` |
| `maxTokens` | integer |

- `reqHash` = SHA-256 of the canonical JSON bytes of that object. TS `reqHash(request)`, Go `ReqHash(request)` or `ReqHashJSON(rawJSON)`. Anything else in the object is refused.
- `resHash` = SHA-256 of the UTF-8 bytes of the model output exactly as returned, with no trimming or normalisation. TS `resHash(output)`, Go `ResHash(output)`.

Both test suites read `vectors/canonical.json` and `vectors/wire.json`; a change to either implementation that breaks byte-for-byte agreement fails both.

## Adding a message type

1. Add `schemas/messages/<type>.json`. The `type` property must be `{ "const": "<type>" }`. Use `../defs.json#/$defs/...` for shared kinds.
2. Run `npm run generate`. It regenerates `src/generated.ts` (TypeScript type, union, schemas) and `fixtures/expected-canonical.json`.
3. Add a Go struct with a `MessageType()` method in `messages.go` and register it in `messageDecoders`. Go refuses to load if a schema has no struct or a struct has no schema.
4. Add `fixtures/<type>/valid/<name>.json` and at least two `fixtures/<type>/invalid/<reason_code>/<name>.json`, then run `npm run generate` again.

Tests fail if `src/generated.ts` or `expected-canonical.json` is stale, if a type has fewer than one valid and two invalid fixtures, or if Go encodes a fixture differently from TypeScript.

## Scripts and tests

| Command | What it does |
| --- | --- |
| `npm run check` | Type-check, Biome lint, unit tests (offline) |
| `npm run test:coverage` | Unit tests with coverage |
| `npm run go:check` | `gofmt -l`, `go vet ./...`, `go test ./...` (offline) |
| `npm run test:network` | Creates a scratch topic on testnet, posts one valid message of each type, reads them back, and writes `.network/scratch.json` |
| `npm run go:test:network` | Reads that scratch topic with the Go reader and compares with the TypeScript result |
| `npm run topics:create` | Creates the two topics. Refuses any network but testnet and does nothing if the config already holds IDs. |
| `npm run generate` | Regenerates `src/generated.ts` and `fixtures/expected-canonical.json` |
| `npm run ens -- <command>` | ENS registrar: `list`, `show` (read-only), `admit`, `update`, `delist`, `remove` (operator writes on Sepolia) |
| `npm run test:network:ens` | Reads `open-models.providers.probono.eth` and the providers index live from Sepolia |

The network commands read `HEDERA_OPERATOR_ID` and `HEDERA_OPERATOR_KEY` from the repo-root `.env`. The key is never printed or written. A DER-encoded key (hex starting with `30`) carries its own type and is used as is. For a raw hex key, the account's key type is read from the Mirror Node and must be `ED25519` or `ECDSA_SECP256K1`; any other type, or none, stops the command.
