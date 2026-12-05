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
| `scripts/` | Funding the donor, running and verifying the demo on the local stack |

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

`npm run fund-donor` records every transfer in `.state/operator-transfers.json`, first as `pending` with its transaction ID, before it is sent. It refuses to start while a pending entry is unresolved: it asks the Mirror Node and records the entry as done or failed, or stops if the Mirror Node does not show it yet. It refuses any transfer that would take the operator's total for this demo past 0.10 USDC or 20 HBAR (and 6 HBAR in one run).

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
