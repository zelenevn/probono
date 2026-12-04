# Provider gateway: build report

Task T06c, built unattended on netcup on 2026-12-04 from [`PLAN.md`](./PLAN.md). Branch `pg/build`, started from `t06b-vendor-gateway` at `edf275a`. Nothing was pushed.

**State:** the gateway is built and every test passes. It has never talked to a real facilitator, Mirror Node, model or testnet, so the payment flow is proven only against fakes. The Docker image was not built.

## What is built

| Part | Where | Commit |
| --- | --- | --- |
| Module, config, contract stubs, `/healthz`, CI workflow | `main.go`, `internal/config`, `.github/workflows/provider-gateway.yml` | `f6b8eef` |
| Upstream client | `internal/upstream` | `fc6bf13` |
| x402 v2 wire types and facilitator client | `internal/x402` | `c09c050` |
| Price table and request pricing | `internal/pricing`, `prices.example.json` | `5f0471b` |
| Mirror Node confirmation | `internal/mirror` | `de074e8` |
| `GET /v1/models` in the simple adapter, with spec and tests | `backend/simple-adapter` | `33a024b` |
| Paid chat completions, model list, replay guard | `internal/server` | `b82439a` |
| Test of the wired gateway for leaks | `main_test.go` | `40cc3f3` |
| Script that pays the gateway in testnet HBAR | `spikes/x402/src/10-pay-gateway.ts` | `6711eb9` |
| Dockerfile, Makefile, README, both `.env.example`, decision 0003 | | `9edabd5` |
| Fixes from the review | | `c4b31c7` |

- The gateway uses the standard library only: `go.mod` has no requirements and there is no `go.sum`.
- `main_test.go` is the test the plan asks for in wave 2. It runs the real handler, facilitator client, Mirror Node client and upstream client against `httptest` fakes that quote back what they were sent, in 14 cases, and checks that the upstream key, the payment header and the transaction bytes appear in no response and no log line. The same cases check which requests reached the model, which were settled and which got the answer.
- [`README.md`](./README.md) describes the behaviour: flow, settings, pricing rules, errors, what a caller is charged for, replay, the log line.

## Final full run

Run at `c4b31c7`, one Go command at a time; the simple adapter with `-p 1`. `exit` is each command's exit status. An empty `gofmt -l` and an empty `git status` after `go mod tidy` mean nothing to format and nothing changed.

```
## backend/provider-gateway (c4b31c7)
$ gofmt -l .
exit 0
$ go mod tidy
exit 0
$ git status --porcelain -- go.mod go.sum
exit 0
$ go vet ./...
exit 0
$ go test -race -count=1 ./...
ok  	github.com/zelenevn/probono/backend/provider-gateway	1.944s
ok  	github.com/zelenevn/probono/backend/provider-gateway/internal/config	1.032s
ok  	github.com/zelenevn/probono/backend/provider-gateway/internal/mirror	5.312s
ok  	github.com/zelenevn/probono/backend/provider-gateway/internal/pricing	1.314s
ok  	github.com/zelenevn/probono/backend/provider-gateway/internal/server	1.895s
ok  	github.com/zelenevn/probono/backend/provider-gateway/internal/upstream	2.130s
ok  	github.com/zelenevn/probono/backend/provider-gateway/internal/x402	2.815s
exit 0
## backend/simple-adapter
$ gofmt -l .
exit 0
$ go mod tidy
exit 0
$ git status --porcelain -- go.mod go.sum
exit 0
$ go vet -p 1 ./...
exit 0
$ go test -p 1 -race -count=1 ./...
ok  	github.com/zelenevn/probono/backend/simple-adapter	1.168s
ok  	github.com/zelenevn/probono/backend/simple-adapter/internal/config	1.035s
ok  	github.com/zelenevn/probono/backend/simple-adapter/internal/server	1.111s
?   	github.com/zelenevn/probono/backend/simple-adapter/internal/upstream	[no test files]
ok  	github.com/zelenevn/probono/backend/simple-adapter/internal/upstream/anthropic	1.216s
ok  	github.com/zelenevn/probono/backend/simple-adapter/internal/upstream/openai	1.258s
exit 0
## spikes/x402
$ npm run typecheck

> typecheck
> tsc -p .

exit 0
```

One run before this one was red. The first full run in wave 2 failed in `internal/mirror`:

```
--- FAIL: TestConfirmPath (0.15s)
    --- FAIL: TestConfirmPath/0.0.7@1796331804.0 (0.03s)
        mirror_test.go:165: requests = [], want "/api/v1/transactions/0.0.7-1796331804-000000000"
```

The test gave `Confirm` 20 ms to make its first request and the machine was busy. I changed the test to stop at the first request, gave the deadline cases 1.5 s, and then ran the package five times and the module three times without a failure (`40cc3f3`). The code under test did not change. Other tests still depend on short timers expiring (20 to 100 ms in `server`, `x402`, `upstream`); they wait for a deadline rather than race one, and none has failed, but a slow CI runner has not been tried.

## How the run differed from the plan's waves

- No Orca workers and no second machine. I coordinated in this one workspace and used subagents: x402 and server on Fable, the rest on Opus, at most three at once. I read each diff and ran its tests before committing it as its own commit.
- Every Go command of every subagent went through one `flock` lock file, so no two Go builds ran at the same time. No build was killed.
- This server has no git identity. Commits are authored as `Claude <noreply@anthropic.com>` through environment variables; git config was not changed.
- `PLAN.md` is kept, although it says to delete it when the build is done: wave 4 (one real payment) is still open, and the file now records the contract changes below. Its "Waves" and "State of netcup" sections still describe the original setup.

## Departures from the plan

Contract changes are in the code and in `PLAN.md` in the same commit.

| What | Plan | Built | Why |
| --- | --- | --- | --- |
| `server.Config.MaxTimeoutSeconds` | absent | added, default 180 | The plan gave no source for `maxTimeoutSeconds`. The spike's 60 would tell a client to sign a payment that expires before a settle that comes up to 75 s later. |
| Limit when both keys are set | `max_completion_tokens` wins | the larger of the two | An upstream that reads only `max_tokens` would produce a large answer for a small price. |
| Limit given only as `max_completion_tokens` | body forwarded unchanged | `max_tokens` with the same value is added (`pricing.Request.HasMaxTokens`) | Review finding 1. |
| Bodies `Inspect` refuses | not specified | a priced key twice or in another case, a `null` or non-integer limit, `n_predict`, `max_new_tokens`, `best_of` | Two JSON parsers must not read a different limit from one body. |
| Price amounts | positive integers | positive integers that fit in int64 | A larger price could be settled but never confirmed. |
| Upstream 401 and 403 | passed through | fixed 502 | They are about the gateway's own key, and vendors quote the key in such bodies. |
| Upstream key in a returned body | not mentioned | replaced with `[redacted]`; redirects not followed | Same reason. |
| Replay entry | kept 5 minutes | released if settle was never attempted, otherwise kept 5 minutes | A payer can retry an unspent payment after an upstream error. |
| Settled transaction ID | not checked | refused if seen in the last 10 minutes or if its valid start is outside 5 minutes back and 1 minute ahead | Two byte strings can carry one transaction. |
| `mirror.Expect.NotBefore` | absent | consensus must not be earlier than the settle call less 30 s | Review finding 2. |
| Mirror Node check | exact credit, one entry | also skips `DUPLICATE_TRANSACTION` records and allows a staked payee's reward | Review findings 3 and 5. |
| Exported errors in `mirror` | none | `ErrInvalidExpect`, `ErrFailed`, `ErrMismatch`, `ErrNotConfirmed` | The caller can tell a failed payment from a late one. |
| Settle and confirm | under the request | detached from the client's cancellation | Once the model has answered, a disconnect must not skip the charge or abandon a settle halfway. |
| `server.Config.MaxInFlight`, `PROVIDER_GATEWAY_MAX_IN_FLIGHT` | absent | default 16, then 503 | Review finding 4. |
| Model list | at start and periodically | fetched on first use and when older than the refresh setting | The server contract has no background loop. A dead upstream is therefore noticed at the first request, not at start. |
| `x402.DecodePayload` | decode | also rewrites the inner payload with unique keys; fields outside the `Payload` struct (`extensions`) are not forwarded | The facilitator must read the transaction the fingerprint covers. |
| Facilitator answers | non-2xx is an error | a 4xx with a well-formed refusal body is a rejection | Some facilitators refuse that way. Not observed on Blocky402. |
| Root `.env.example` | | `PROVIDER_NODE_PORT` and `MODEL_UPSTREAM_URL` replaced by the real setting names | They were marked provisional. |

## What the reviewer found

An Opus subagent got the code and the plan, not my view of it. It proved findings 1 to 5 with scratch tests, which it put into the package directories, ran and deleted; the tree was clean afterwards.

| # | Finding | Severity | What I did |
| --- | --- | --- | --- |
| 1 | A limit given only as `max_completion_tokens` is priced by it, but an upstream that reads only `max_tokens` generates without a limit | high | Fixed: `max_tokens` is added with the same value. |
| 2 | One payment buys a second answer after a restart or from a second gateway with the same payee, if the facilitator reports a resubmitted transaction as success | high, if the facilitator does that | Fixed for payments older than 30 s by the consensus-time check. Inside 30 s it still depends on the facilitator; see below. |
| 3 | A staked payee's reward breaks the exact-credit check: paid, no answer | medium | Fixed. |
| 4a | One transaction under several byte forms runs the model once per form (it pays and is answered once) | medium | Not fixed; see below. |
| 4b | A request the upstream fails on can be retried with the same payment for ever | medium | Not fixed; see below. |
| 4c | No cap on concurrent paid requests | medium | Fixed: `MaxInFlight`. |
| 5 | A `DUPLICATE_TRANSACTION` record under the same ID stops confirmation: paid, no answer | medium-low | Fixed. |
| 6 | Write timeout and shutdown are shorter than a paid request can take | low | Fixed. |
| 7 | Config accepts a payee equal to the fee payer, prices above int64, redirects on the facilitator and Mirror Node clients | low | Fixed, with leading zeros in IDs and an unvalidated fee payer from `/supported`, which the packaging subagent found. |
| 7 | Config accepts an upstream timeout up to 180 s, token prices not checked against decimals, a network that does not match the URLs, plain http for the facilitator | low | Not fixed; see below. |
| 8 | Two parsers disagree on transaction IDs with leading zeros | low | Fixed. |
| 9 | Upstream 4xx and 5xx bodies reach the caller as they are | note | Left: the plan chose pass-through. The key is redacted and `nosniff` is set. |

Not fixed, and why:

- **4a.** Closing it means reading the transaction ID out of the Hedera protobuf before verify. That is a hand-written protobuf reader in a standard-library-only service, on the path that guards payments, and I did not want to add it unreviewed. The extra forms are refused with 409 after settle and get no answer.
- **4b.** Keeping the replay entry after an upstream error would stop an honest payer from retrying an unspent payment, and would not stop an attacker, who can sign a new payment for free.
- **Running the model before the payment is final** is the plan's decision (settle after the upstream answers). A caller with a funded account can therefore make the model work without paying: by emptying the account before the settle, by signing a transaction that expires during the model call, or through 4a and 4b. No answer is sent in any of these. `MaxInFlight` bounds it; there is no rate limit.
- **Finding 2 inside 30 s.** Two gateways with the same payee and price do not share the replay guard. The remaining window needs storage they share.
- **The rest of finding 7** are owner decisions: an upstream timeout above about 100 s cannot fit a client's validity window, but the right cap depends on the client.

Also known, from the same review:

- A caller can pay and get no answer when the settle call fails halfway, when the Mirror Node shows the payment after `CONFIRM_TIMEOUT`, when the caller disconnects after the model answered, or when writing the answer fails. The gateway logs the transaction ID at `ERROR`. There is no refund and no way to fetch the answer again.
- The gateway trusts the facilitator for the settled transaction ID. It does not check that the ID belongs to the payment it sent.
- The price does not depend on the size of the prompt.
- The 30 s consensus allowance cuts both ways: a host whose clock runs more than 30 s ahead of the network withholds every paid answer.

## Not verified

- **No real payment.** Wave 4's testnet payment was not made: this server has no keys and must not reach the network. `npm run pay:gateway` in `spikes/x402` is written for it and type-checks, but has never run.
- **The wire format against Blocky402.** Types and bodies come from decision 0001 and the spike's code. `spikes/x402/node_modules` was installed only for the type-check; the x402 subagent did not read the library's types. The e2e subagent read `@x402/core` 2.33.0 and reports that the library's payload passes `DecodePayload` and `Matches`.
- **Whether Blocky402 reports a resubmitted transaction as success.** This decides how much finding 2 matters. Sending one payload to `/settle` twice on testnet settles it.
- **Mirror Node details taken from memory, not from a live response:** that `nonce` and `scheduled` are always present (if not, nothing confirms and every paid answer is withheld), that staking rewards appear in both `transfers` and `staking_reward_transfers`, and that duplicate records are listed under the same ID.
- **Which limit key each upstream honours** (Ollama, llama.cpp, vLLM), and whether any reads a limit from a nested key such as `options.num_predict`. A real OpenAI endpoint may refuse a body that has both `max_tokens` and `max_completion_tokens`, which the gateway now produces for a caller who sends only the second.
- **Token assets.** The Mirror Node check handles `token_transfers`, tested against fakes only. Decision 0001 never ran USDC either.
- **The gateway with the simple adapter behind it.** Each side is tested against the other's format, not together.
- **The Docker image and the Makefile.** Not built or run; `make -n build` parses.
- **The CI workflow.** Never run on GitHub. It is a copy of `simple-adapter.yml` with a different tidy check.
- **Which model each subagent ran on.** I asked for Fable or Opus per the plan and cannot confirm it from here.
