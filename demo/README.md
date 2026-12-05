# The demo task: a funded literature summary

One small, fixed research job that a grant pays for, and the tools that turn its paid calls into a report anyone can open. A lab agent opens a grant, publishes the request with this folder's specification, waits for a donor, makes every paid model call itself, builds the report and posts it as the grant's result. Every row of the report traces back to a paid call on the ledger.

The claim is narrow, and the report says so itself: it shows what the money bought and that every part of it was paid for and recorded. It does not claim the summary is good science.

## The job

A literature summary of 20 arXiv abstracts on machine learning for antibiotic and antimicrobial discovery.

- One paid call per abstract extracts four things as four labelled lines: `QUESTION:`, `METHOD:`, `FINDING:`, `EVIDENCE:` (the data, benchmark or experiment the main finding rests on, or "not stated in the abstract").
- One more paid call writes a synthesis of at most 150 words from the extractions that follow those four lines, citing papers by their arXiv IDs.
- The plan is one line: 21 calls of `llama3.2:3b` from `provider.providers.probono.eth`. At the local gateway's 0.001 USDC per call, the budget is exactly 0.021 USDC.

Every call is sent with temperature 0 and seed 0 (`job.json` declares the seed, and the tools refuse a job whose seed is not the one `paid_call` sends).

## Files

| File | What it is |
| --- | --- |
| `dataset.json` | 20 papers: arXiv ID, title, authors, date, link, abstract. SHA-256 `589b3fc34c05065b27d6ba7cc1880f300d632788a6cbda20a50594cbf8b8b9b1` |
| `extraction-prompt.md` | The fixed extraction prompt, filled with `{{id}}`, `{{title}}`, `{{abstract}}` |
| `synthesis-prompt.md` | The fixed synthesis prompt, filled with `{{count}}`, `{{topic}}`, `{{notes}}` |
| `specification.md` | What the lab publishes with its request and donors read; names the dataset by its hash and states the plan |
| `job.json` | Title, provider, model and seed |
| `task.md` | The task the unattended lab agent is given, in plain prose |
| `treasury-policy.json` | The donor agent's fixed swap limits for the two-agent run; its hash is in every `treasury.decision` |
| `scripts/` | Funding the donor, the pool tools, running and verifying the demo on the local stack |

The dataset and `job.json` are excluded from Biome so a formatter can never change the dataset's bytes and so its hash.

## The dataset: source and terms

The abstracts were collected on 2026-12-05 with one request to the arXiv API (`export.arxiv.org/api/query`), searching abstracts for antibiotic or antimicrobial work that mentions machine learning, deep learning or generative models together with discovery or design, newest first. From the 60 results, 20 were chosen that are on topic, recent (2022 to 2026, most from 2025 and 2026), between 850 and 1,650 characters long and free of TeX markup. Whitespace in titles and abstracts is collapsed to single spaces; nothing else is changed.

Terms, checked on arXiv's own site, in the [Terms of Use for arXiv APIs](https://info.arxiv.org/help/api/tou.html): "You are free to use descriptive metadata about arXiv e-prints under the terms of the Creative Commons Universal (CC0 1.0) Public Domain Declaration", and its footnote defines descriptive metadata as including "title, abstract, authors, identifiers, and classification terms". The same page lists "Retrieve, store, transform, and share descriptive metadata about arXiv e-prints" among the things users can and should do. The e-prints themselves (PDFs, sources) are not copied; the report links to each paper's arXiv abstract page, as the page asks.

## The model's context

The local stack serves `llama3.2:3b` through Ollama 0.40.21 with Ollama's default context of **4,096 tokens** (`ollama ps` shows `CONTEXT 4096` while the model is loaded; the model itself supports 131,072). A longer prompt is cut silently: a prompt of about 12,000 tokens was evaluated as 2,050 tokens, with no error. Measured prompt sizes grow linearly up to the limit (1,631, 2,431, 3,231 and 3,871 tokens for four test prompts), so a prompt must stay below about 3,840 tokens to leave room for the 256-token answer.

An extraction prompt is about 400 to 500 tokens. Each extraction answer is about 90 to 100 tokens. The synthesis prompt carries only the parsed four lines of each paper, and `synthesis_prompt` refuses to assemble one over 14,000 characters (about 2,800 tokens at the measured 5 characters per token; 3,500 even at 4), leaving room for the 256-token answer, so the model always sees every paper it is asked to cite. The real synthesis prompt's size is given in "The proof runs" below.

## Run it

Needs the local stack running (`deploy/local/README.md`), Node 22.18 or later, `claude` logged in, and:

```sh
cd demo && npm install
npm run fund-donor -- --amount 0.05   # USDC operator → donor (--hbar <n> for HBAR), and writes .state/mandate.json; no amount writes the mandate only
npm run run -- --label full           # the whole job, unattended
npm run run -- --label refused --max-calls 6   # the same job with a session ceiling of 6 calls
npm run verify -- <grant id> [--partial] [--wait-close]
npm run rebuild -- <grant id>         # renders the report again from its saved inputs and compares bytes
```

`npm run fund-donor` records every transfer in `.state/operator-transfers.json`, first as `pending` with its transaction ID, before it is sent. It refuses to start while a pending entry is unresolved: it asks the Mirror Node and records the entry as done or failed, or stops if the Mirror Node does not show it yet. It refuses any transfer that would take the operator's total for this demo past 0.10 USDC or 40 HBAR (and 6 HBAR in one run).

`npm run run` reads `deploy/local/.env` and never prints a value from it. It:

1. starts the unattended lab run, `node agents/grant-tools/src/run-lab.ts --task demo/task.md`, with this configuration (see `scripts/stack.ts`):

   | Variable | Value |
   | --- | --- |
   | `AGENT_ROLE` | `lab` |
   | `AGENT_DATA_DIR` | `demo/.state/lab` (decision log, records, grant keys, reports) |
   | `AGENT_ACCOUNT_ID`, `AGENT_ACCOUNT_KEY`, `AGENT_ENS_NAME` | the stack's lab |
   | `POLICY_SIGNER_URL`, `POLICY_SIGNER_TOKEN`, `PROBONO_POLICY_KEY` | the stack's signer |
   | `PROBONO_NAME_SOURCE`, `PROBONO_NAME_DIRECTORY` | `file`, `deploy/local/.state/names.json` |
   | `REQUEST_FEED_TOPIC_ID`, `RECEIPT_LOG_TOPIC_ID` | the stack's scratch topics |
   | `PROBONO_JOB_DIR` | `demo` |
   | `PROBONO_RESULT_BASE_URL` | `http://127.0.0.1:8099/reports` (`--base-url` changes it) |
   | `AGENT_SESSION_MAX_CALLS` | 21 (`--max-calls` changes it) |
   | `AGENT_SESSION_MAX_USDC` | 0.021, the mandate's per-grant amount |
   | `AGENT_MAX_TURNS` | 80 (`--turns`) |
   | `AGENT_RUN_TIMEOUT_SECONDS` | 2700 (`--timeout`) |
   | `AGENT_WAIT_MAX_SECONDS` | 600 |
   | `AGENT_MODEL` | `sonnet` (`--model`) |

2. watches the scratch request feed for the lab's `grant.request` with the job's title and funds it with the exact budget using the donor's command line, `probono fund-grant --grant <id> --amount <budget>`, so the donor's five checks and mandate still run (`PROBONO_DONOR_MANDATE` = `demo/.state/mandate.json`, `PROBONO_DONATIONS_PATH` = `demo/.state/donor/donations.json`);
3. serves the reports folder on `127.0.0.1:8099` while it verifies, so the posted address can be fetched;
4. verifies the grant (below), waits for the signer to close it, and writes the evidence, with balances before and after, to `demo/.state/runs/<label>-<time>.json`. If verification itself fails, the evidence is still written with the error in `verificationError`, and the run exits 1.

`npm run verify` checks: the settled payments equal the plan (or, with `--partial`, are fewer); the spent amount equals the budget; the budget equals calls × unit price; a result is posted and its hash is the report file's hash; the bytes fetched from the posted address have that hash; the report links exactly the grant's payments and the Mirror Node shows each as `SUCCESS`; each payment has a matching receipt on the receipt topic; the indexer's `GET /grants/{id}/payments` lists the same payments, all `matched`; a second build from the saved inputs is byte-identical; and with `--wait-close`, the signer closed the grant and returned the unspent amount.

`demo/.state/` is git-ignored. It holds the demo's grant keys (mode 0600), which `deploy/local/teardown.sh` does not see: a demo grant is emptied by the signer when it closes (after the result is posted) or expires, and `npm run verify -- <id> --wait-close` confirms it.

## Hosting the report

The posted address is `<PROBONO_RESULT_BASE_URL>/<grantId>.html`. For it to work for anyone, copy `demo/.state/lab/reports/<grantId>.html` unchanged to a public static host whose base URL is the one the run was configured with, before or right after the result is posted. The file is self-contained and needs nothing else. The proof runs used `http://127.0.0.1:8099/reports`, which only this machine can fetch: for the video, run with `--base-url https://<public host>/<folder>` and upload the file there.

## The proof runs

On 2026-12-05, on the local stack, with the final prompts; evidence in `demo/.state/runs/`.

**Full run**: grant `grant-802b8c748a6fc942`, account `0.0.11745906`. The unattended lab run took 486 s, 30 agent turns and 29 tool calls (Claude Code's estimate 0.58 USD with `sonnet`) and exited 0. Request `0.0.11744728-1796476050-487882270`; funding transfer `0.0.11744729-1796476060-228861371` (0.021 USDC) and `grant.funding` `0.0.11744729-1796476070-518510218` by `probono fund-grant`; 21 paid calls of 0.001 USDC, from `0.0.7162784-1796476075-057241222` to the synthesis `0.0.7162784-1796476449-519727982`; result `0.0.11744728-1796476506-155683434`, report SHA-256 `5f2822c97a47296da688078cb399eeb5768208f4dfa8f8754d270185e7bfb583`. Every check passed: 21 of 21 payments, spent 0.021 = budget 0.021, posted hash = file hash = hash of the bytes served at the posted address, 21 SUCCESS on the Mirror Node, 21 receipts matched at the gateway and the indexer, a byte-identical rebuild, the grant closed with nothing unspent. All 20 extractions follow the four labelled lines; 2 give "not stated in the abstract" as the evidence. The synthesis prompt was 12,236 characters. The synthesis cites 7 of the 20 papers and also `2602.14926v2`, a mistyped ID (the dataset has `2602.14926v1`); the report says so.

**Run with refused calls** (`--max-calls 6`): grant `grant-319674817ca5d101`, account `0.0.11746022`. 146 s, 16 turns (0.26 USD), exit 0. Funding `0.0.11744729-1796476585-613007939`; six paid calls (`0.0.7162784-1796476598-525816702` to `0.0.7162784-1796476666-896844662`); the seventh and eighth `paid_call` were refused with `session_call_ceiling`, after which the agent built and posted the report (`0.0.11744728-1796476692-157890549`, SHA-256 `51bc64994d15f6ea70382c5f1ba4d5a6ba7c9d45709c8eda8c928d911a4be94a`). The report shows 6 extracted rows, 2 rows "No answer: the paid call was refused (session_call_ceiling).", 12 rows "No answer: no paid call was made for this paper.", spent 0.006 and unspent 0.015 USDC. The signer closed the grant and returned 0.015 USDC to the donor (`0.0.11700642-1796476724-233660264`). Every check passed. The posted report's synthesis section wrongly read "no paid call was made for this paper" under a note saying the model wrote it; the code now says "No synthesis: no paid call was made for it.", so a rebuild of that grant with the current code differs from the posted bytes in that one passage.

**Earlier runs**, with the first prompts: `grant-a509b98811be4d91` (full, all checks passed; "Limitation" was "not stated" for 19 of 20 papers and the synthesis cited no IDs, which led to the "Evidence" item and the new synthesis prompt) and `grant-63be3e5916b019d7` (the donor's transfer failed for lack of HBAR, `INSUFFICIENT_PAYER_BALANCE`; the lab waited out the window, made no call and exited 4; the grant expired empty).

## The two-agent run: a donor agent swaps and funds

The same job, with the donor side also run by an agent and no person involved: the lab agent publishes the request; a donor agent that holds HBAR and no USDC swaps HBAR for exactly the USDC the grant needs on SaucerSwap, under a fixed policy, and funds it; the lab agent does the paid work and posts the report; the signer closes the grant.

```sh
cd demo
npm run pool -- status                         # the pool against Hedera's rate, and what the budget costs in HBAR
npm run run -- --label two-agent --donor agent  # both agents, from request to closed grant
npm run verify -- <grant id> --wait-close --donor agent --evidence .state/runs/<file>.json
```

`--donor cli` (the default) keeps the run described above. With `--donor agent`, `npm run run`:

1. refuses to start while an earlier request from the lab is still open for funding: the donor agent would see both and might fund the old one, which happened in a proof run;
1. **checks the pool** (`--pool check`, the default). If its price is more than 300 bps from Hedera's exchange rate, it rebalances it with one swap from the operator (below), within the pool limit; if that is not possible, or the price is still more than 300 bps off, it refuses to start and says why. `--pool as-is` skips the check and leaves the donor's policy as the only guard; it exists for the rejection run.
2. **empties the donor of USDC**: whatever USDC the stack's donor holds goes back to the operator, recorded in `.state/donor-transfers.json` before it is sent. With `--pool check`, the default, it refuses to start if the donor holds less HBAR than the swap, about 2 HBAR for the first-gift fee (the new grant account's token association, about 1.17 HBAR), gas and messages, and the policy's reserve (`npm run fund-donor -- --hbar <n>` tops it up).
3. starts the lab run as above (`--fund-minutes <n>` gives donors fewer than 20 minutes, through a copy of `task.md` in `.state/`);
4. when the lab's `grant.request` appears on the feed, starts the unattended donor round, `node agents/grant-tools/src/run-donor.ts`, with this configuration (`scripts/donor-agent.ts`):

   | Variable | Value |
   | --- | --- |
   | `AGENT_ROLE` | `donor` |
   | `AGENT_DATA_DIR` | `demo/.state/donor-agent` (decision log, run reports, swap record) |
   | `AGENT_ACCOUNT_ID`, `AGENT_ACCOUNT_KEY`, `AGENT_ENS_NAME` | the stack's donor |
   | `PROBONO_DONOR_MANDATE` | `demo/.state/mandate.json`: 0.021 USDC per grant, 100 % of a grant, 1 USDC in total |
   | `PROBONO_DONATIONS_PATH` | `demo/.state/donor/donations.json`, shared with the command-line donor so the mandate counts every gift |
   | `PROBONO_TREASURY_POLICY` | `demo/treasury-policy.json` |
   | `PROBONO_SWAPS_PATH` | `demo/.state/donor-agent/swaps.json` |
   | `AGENT_SESSION_MAX_USDC` | the budget, 0.021 |
   | `AGENT_SESSION_MAX_HBAR` | 1.5 × the HBAR the pool asks for the budget, rounded up to 0.1, at most `maxSwapHbar` |
   | `AGENT_SESSION_MAX_CALLS` | 3: one swap, one gift and one refused attempt. Every money-moving attempt counts, refused ones included (a swap executed before its decision reached the Mirror Node is refused with `decision_unknown` and used up a call in a proof run); the USDC and HBAR ceilings still allow only one gift and one swap |
   | `AGENT_MAX_TURNS`, `AGENT_RUN_TIMEOUT_SECONDS`, `AGENT_MODEL` | 30, 900, `sonnet` (`--donor-turns`, `--donor-timeout`, `--donor-model`) |
   | the signer, names and scratch topics | as for the lab |

   If the donor round exits with anything but 0 while the grant is still open, has accepted nothing, and no `treasury.decision` from the donor after the request was rejected, it starts one more round after 15 s (at most two rounds). A rejected swap is never retried: a new round would only search for an amount the limits let through. Every round's exit code, summary and report go into the evidence (`donorRounds`), and the checks use the last round's exit code;
5. waits for both agents and records both exit codes, both run summaries and both final reports in the evidence file;
6. verifies: every check above, and for this mode (`verifyDonorAgent` in `scripts/verify.ts`): the donor's USDC before the run was below the budget; the donor published exactly one approved `treasury.decision` for a swap after the request, whose `policyHash` is the hash of `treasury-policy.json`; exactly one `treasury.swap` names that decision; the Mirror Node shows its transaction as `SUCCESS`, the USDC credited to the donor is at least the decision's minimum (and the minimum the message states), and the HBAR swapped (the donor's debit less the fee) is at most `maxSwapHbar` and equals the message's `hbarIn`; the gift reached consensus after the swap, from the donor, for exactly the budget, to the grant account; the donor's HBAR afterwards is at least `minReserveHbar`; both agents exited 0. When the lab posted nothing (exit 4), it instead waits for the signer to end the grant and records whether it ended empty;
7. writes a **timeline** into the evidence: one entry per event from the request to `grant.closed`, each with its consensus time and transaction ID (`grant.request`, every `treasury.decision` the donor published after it, the swap, `treasury.swap`, the gift transfer, `grant.funding`, each paid call, `grant.result`, the refunds and `grant.closed`).

`npm run fund-donor` writes the mandate with a total of 1 USDC, raised from 0.15 (and from 0.10 before that, when the donor had given 0.063 of the 0.10). The operator's own limit for USDC sent to the donor stays 0.10.

### The treasury policy

`treasury-policy.json`, which the donor's tools load and hash (decision 0004 and `agents/tools/README.md`, "The donor's swap", say what each rule does):

| Field | Value | What it means here |
| --- | --- | --- |
| `maxSwapHbar` | 3 | no single swap above 3 HBAR; the budget takes about 0.5 at a fair price |
| `maxDailyHbar` | 10 | at most 10 HBAR swapped in 24 hours, counted from the ledger and the feed |
| `maxSlippageBps` | 100 | the swap's minimum output is the quote less 1 %, enforced by the router |
| `maxDeviationBps` | 800 | the quote may differ from Hedera's exchange rate by at most 8 % |
| `maxQuoteAgeSeconds` | 120 | a decision is executed within two minutes of its quote or not at all |
| `minReserveHbar` | 3 | the donor keeps at least 3 HBAR after the swap |
| `verifiedGrantsOnly` | true | a swap must be covered by the needs of requests that passed all five checks |

### The pool

No SaucerSwap testnet pool held Circle's testnet USDC (`0.0.429274`), the token the project uses, so on 2026-12-04 the team created one: a V1 pair of WHBAR and that USDC (pair `0.0.11735415`, LP token `0.0.11735416`, router `0.0.19264`), seeded by the stack's operator at Hedera's exchange rate ([decision 0004](../docs/decisions/0004-saucerswap.md)). The pool is public: anyone on testnet can trade in it, and others do.

On 2026-12-05 at 09:32 account `0.0.8150387` swapped 600 HBAR for 7.11 USDC in it (`0.0.7314364-1796459548-841004671`), and other accounts made small swaps after that. By the afternoon it held about 867 HBAR and 2.48 USDC: 1 HBAR bought 0.0029 USDC against Hedera's 0.0425, about 15 times less (9,326 bps). Testnet HBAR is free and testnet USDC is scarce, so a fairly priced pool is worth draining; that is why the pool is now small, and why the run checks it every time.

**How the donor is protected from a mispriced pool.** The donor's policy compares every quote with Hedera's exchange rate and rejects a swap that deviates by more than 800 bps (`max_deviation`); the router refuses any swap that would return less than the decision's minimum; `maxSwapHbar`, `maxDailyHbar` and `minReserveHbar` bound what any single decision can cost. And the agent reads the same quote and the reference before it proposes. A mispriced pool therefore costs the donor at most the fee for one `treasury.decision` message, and the grant goes unfunded rather than overpaid.

**Pool tools** (`scripts/pool.ts`, arithmetic in `scripts/pool-math.ts`), run as the stack's operator:

- `npm run pool -- status`: the reserves, the pool's price and Hedera's rate in micro-USDC per HBAR, the difference in bps, the next hourly rate, and what the budget costs in HBAR from the pool (the router's `getAmountsIn`) and at the rate.
- `npm run pool -- rebalance [--confirm]`: the single swap from the operator that brings the price back to the rate, either way: USDC for HBAR (`swapExactTokensForETH`) when HBAR is cheap in the pool, HBAR for USDC (`swapExactETHForTokens`) when it is dear. The input is the smallest that reaches the rate under the V1 formula with its 0.3 % fee; it trades only if the router quotes exactly the computed output, with a 1 % minimum and a two-minute deadline.
- `npm run pool -- resize [--usdc 1.5] [--confirm]`: the one-time resize. The operator removes all its liquidity (`removeLiquidityETH`) and gets the pool's HBAR and USDC back. The pair keeps a little liquidity it cannot withdraw (the permanent minimum and SaucerSwap's protocol share) at the old price, and adding liquidity follows the pair's current ratio, so it first swaps that remnant to Hedera's rate, then adds the target USDC and the matching HBAR (`addLiquidityETH`), then rebalances once more.

Every pool transaction is recorded in `.state/pool-transfers.json` as `pending`, with its transaction ID, before it is sent, and settled from the Mirror Node afterwards; a pending entry left by an interrupted run is settled first. The operator may put at most 10 USDC into the pool for this work in total (counted gross: what came back from the withdrawal is not netted). Hedera's rate changes every hour, often by a few percent, so the pool drifts from it even when no one trades; the 300 bps check before each run catches that.

### The two-agent proof runs

On 2026-12-05, on the local stack; evidence in `demo/.state/runs/`, logs in `demo/.state/*-run*.log`, `demo/.state/resize.log`.

**The policy says no** (`--pool as-is --fund-minutes 3`): grant `grant-df5fd56a27070b37`, account `0.0.11746962`, request `0.0.11744728-1796480905-794974683`. The pool stood at 2,861 micro-USDC per HBAR against Hedera's 42,479 (9,326 bps). The donor's 0.054 USDC went back to the operator first (`0.0.11744729-1796480878-540205545`). The donor agent read the quote (7.42 HBAR for the 0.021 USDC budget) against the reference and proposed `skip` itself, with the reason "Pool quote of 7.42 HBAR for 0.021 USDC is ~15x worse than Hedera's rate (0.315 USDC) and exceeds the 3 HBAR session ceiling; skipping." That is decision `swap-cc8f6751ef1ae26d`, a `treasury.decision` with verdict `approved` (a skip has nothing to reject) on the feed (`0.0.11744729-1796480933-453757487`). It did not propose a full swap, saying a rejection would end swap proposals for the session; had it proposed the full 7.42 HBAR, `max_swap` would have rejected it before `max_deviation`. No swap and no gift: donor exit 4 (40 s, 7 turns, 0.08 USD), lab exit 4 (211 s, 6 turns, 0.15 USD), and the grant expired with nothing accepted, spent or paid.

**The resize** (`npm run pool -- resize --confirm`), from 866.99 HBAR and 2.480793 USDC at 2,861 (9,326 bps below the rate) to 35.3069393 HBAR and 1.499827 USDC at 42,479, 0 bps from the rate of 127,439 cents per 30,000 HBAR:

| Step | Transaction | Operator, net of the fee |
| --- | --- | --- |
| LP allowance | `0.0.11700642-1796481110-348458571` | |
| Withdraw all 463,197,275 LP tokens | `0.0.11700642-1796481112-358114084` | +866.81 HBAR, +2.480278 USDC (fee 4.81 HBAR) |
| The remnant left: 0.17984722 HBAR, 0.000515 USDC (96,122 LP units the operator never held: the permanent 1,000 and SaucerSwap's protocol share minted at withdrawal) | | |
| USDC allowance | `0.0.11700642-1796481125-729790911` | |
| Price the remnant: 0.001471 USDC in | `0.0.11700642-1796481125-329013500` | +0.13 HBAR (fee 1.74) |
| USDC allowance | `0.0.11700642-1796481135-812209685` | |
| Add liquidity: 1.498014 USDC and 35.256114 HBAR | `0.0.11700642-1796481137-759645667` | 72,503,575 LP tokens (fee 0.49) |
| Rebalance: 0.00408432 HBAR in | `0.0.11700642-1796481145-151546628` | +0.000173 USDC (fee 0.29) |

USDC the operator put into the pool for this task: 1.499485 of the 10 allowed.

**Two full runs that did not pass**, both on the resized pool:

- `grant-da2c02232b7b7e75` (request `0.0.11744728-1796481199-574895483`): the donor agent's `propose_swap` failed with `unexpected_error` because a Mirror Node read of the feed timed out after 10 s; nothing was published, donor exit 4 (35 s, 6 turns, 0.04 USD). The run was stopped by hand (lab exit 143). That led to the second donor round described above.
- `grant-9cea749defafeaf4` (request `0.0.11744728-1796481328-949327974`): the grant from the stopped run was still open, so the donor agent saw two verified requests. It proposed a `partial` swap of 0.5102 HBAR (decision `swap-1cfb928fd6d388f1`, approved, minimum 0.021087 USDC, `0.0.11744729-1796481355-813089279`). Its first `execute_swap` was refused with `decision_unknown` because the decision was not yet on the Mirror Node, and that refusal used one of the two session calls. The second attempt swapped (`0.0.11744729-1796481362-755603067`, `SUCCESS`, 0.5102 HBAR for 0.021301 USDC, fee 0.29 HBAR; `treasury.swap` `0.0.11744729-1796481366-126791399`), and the gift was refused with `session_call_ceiling` (exit 4, 48 s, 12 turns, 0.06 USD). The second round gave the 0.021 USDC to the stale grant `grant-da2c02232b7b7e75` (`0.0.11744729-1796481422-094345567`, `grant.funding` `0.0.11744729-1796481423-450061114`; exit 0, 42 s, 9 turns, 0.05 USD), not to this run's grant, which expired empty (lab exit 4, 7 turns, 0.12 USD). The signer returns that 0.021 USDC to the donor when `grant-da2c02232b7b7e75` passes its spend-by time, 15:53 UTC. Hence the 3-call ceiling and the refusal to start beside an earlier open request.

**The full two-agent run** (`npm run run -- --label two-agent --donor agent`, started 15:11 UTC): grant `grant-56d4af4d69d47cdf`, account `0.0.11747524`. Every check passed, the report rebuilt byte for byte (SHA-256 `b21791193e751d4b3a30ed1c6a5ca59c50a8f8b641ee6b6de6b15ed129f3d047`), and the signer closed the grant with 0.021 accepted, 0.021 spent and nothing to return.

- Before anything was opened, the pool stood at 41,279 micro-USDC per HBAR (35.8171393 HBAR, 1.478526 USDC) against Hedera's new hourly rate of 44,244: 670 bps apart. The run rebalanced it as the operator: 0.052254 USDC in for 1.21909427 HBAR out (allowance `0.0.11700642-1796483481-344546761`, swap `0.0.11700642-1796483484-644164950`, fee 1.67 HBAR), leaving 34.59804503 HBAR and 1.53078 USDC at 44,244, 0 bps. After the donor's swap the pool stood at 43,037 (272 bps). USDC the operator has put into the pool for this task: 1.551739 of 10.
- The donor's 0.000301 USDC went back to the operator (`0.0.11744729-1796483492-229695513`); it started with 0 USDC and 6.25238465 HBAR.
- Donor round 1 hit the Mirror Node timeout again in `propose_swap` (`unexpected_error`, nothing published; exit 4, 35 s, 6 turns, 0.04 USD). Round 2 (exit 0, 53 s, 10 turns, 0.06 USD) proposed `full` 0.48268303 HBAR, approved; its first `execute_swap` was refused with `decision_unknown` (the third call covered it), the second swapped, and it gave exactly 0.021 USDC.
- The lab exited 0 after 755 s, 30 turns, 29 tool calls, 0.58 USD, with 21 paid calls and none refused.
- The donor spent 1.93262942 HBAR: 0.48268303 swapped, 0.27580992 swap gas, 1.15268127 gift fee (the grant account's token association), and 0.02145520 for its three messages (`treasury.decision` 0.01046633, `treasury.swap` 0.00484125, `grant.funding` 0.00614762). It ended with 4.31975523 HBAR, above the 3 HBAR reserve.

| Consensus time (UTC) | Event | Transaction |
| --- | --- | --- |
| 15:12:06.704 | `grant.request` published by the lab | `0.0.11744728-1796483518-654164554` |
| 15:13:25.113 | `treasury.decision` `swap-2aa08f8f0e09bca7`: full 0.48268303 HBAR, approved, minimum 0.02079 USDC | `0.0.11744729-1796483596-853460952` |
| 15:13:30.993 | swap on SaucerSwap: 0.48268303 HBAR for 0.021 USDC, `SUCCESS` | `0.0.11744729-1796483603-626578242` |
| 15:13:38.193 | `treasury.swap` for `swap-2aa08f8f0e09bca7` | `0.0.11744729-1796483614-142305712` |
| 15:13:41.864 | gift of 0.021 USDC to the grant | `0.0.11744729-1796483613-654502463` |
| 15:13:46.893 | `grant.funding` by `donor.donors.probono.eth` | `0.0.11744729-1796483618-747903874` |
| 15:14:18.093 to 15:23:51.535 | 21 paid calls of 0.001 USDC | `0.0.7162784-1796483624-697233748` to `0.0.7162784-1796484167-186043777` (all 21 in the evidence) |
| 15:24:06.813 | `grant.result` posted by the lab | `0.0.11744728-1796484240-634704026` |
| 15:24:20.144 | `grant.closed`, spent 0.021 USDC, no refunds | `0.0.11700642-1796484255-189421318` |

Evidence: `demo/.state/runs/two-agent-2026-12-05T15-11-43-239Z.json`.
