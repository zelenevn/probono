# Spike T02: x402 payment from a 2-of-3 threshold account on Hedera testnet

Question: can an x402 `exact` payment on Hedera be paid by an account whose key is a 2-of-3 threshold KeyList, with the lab and policy keys signing the same bytes in two separate hops? The answer and evidence are in [`docs/decisions/0001-x402-payer.md`](../../docs/decisions/0001-x402-payer.md).

Throwaway code. Testnet only: `src/env.ts` refuses to start if `HEDERA_NETWORK` is anything but `testnet` or `HEDERA_MIRROR_URL` is not the testnet mirror, and every client is built with `Client.forTestnet()`.

## Prerequisites

- Node 20+ and npm (`npm install` in this folder; the package is self-contained, the repo has no pnpm workspace).
- A funded testnet operator account holding a few HBAR and some test USDC (token `0.0.429274`, from https://faucet.circle.com).

## Environment

Read from the repo root `.env` (names from `.env.example`), then `spikes/x402/.env`, then `spikes/x402/.env.spike`; later files override earlier ones. All three are git-ignored; `.env.spike` is ignored by the root `.env.*` rule; the scripts check this with `git check-ignore` before writing to it.

| Variable | Needed by | Notes |
| --- | --- | --- |
| `HEDERA_NETWORK` | all | must be `testnet` or unset |
| `HEDERA_OPERATOR_ID`, `HEDERA_OPERATOR_KEY` | 00, 02, 03, 04, local facilitator, 08 | DER or raw hex; the key type for raw hex is read from the Mirror Node |
| `HEDERA_USDC_TOKEN_ID` | optional | defaults to `0.0.429274` |
| `PROVIDER_ACCOUNT_ID` | 02, 03, 05, 07, 08 | payee; `npm run setup:payee` creates one if unset |
| `X402_FACILITATOR_URL` | optional | pin a facilitator; otherwise the first hosted one listing `hedera:testnet` is used |
| `LOCAL_FACILITATOR_URL`, `LOCAL_FACILITATOR_PORT` | optional | step 7 also probes the local facilitator when the URL is set; port defaults to 4022 |

Written by the scripts into `.env.spike`: `PROVIDER_ACCOUNT_ID`/`PROVIDER_ACCOUNT_KEY` (00), `GRANT_ACCOUNT_ID`, `GRANT_LAB_KEY`, `GRANT_POLICY_KEY`, `GRANT_REFUND_KEY` (04), `SPEND_ACCOUNT_ID`/`SPEND_ACCOUNT_KEY` (08), `NESTED_GRANT_ACCOUNT_ID`, `NESTED_GRANT_LAB_KEY`, `NESTED_GRANT_POLICY_KEY`, `NESTED_GRANT_REFUND_KEY` (10). Private keys are never printed.

## Commands

| Step | Command | What it does |
| --- | --- | --- |
| 1 | `npm run step1:survey` | `GET /supported` on Blocky402, x402.org and Launa; prints `hedera:testnet`, fee payer, extra |
| 0 | `npm run setup:payee` | creates a payee with unlimited auto-association if `PROVIDER_ACCOUNT_ID` is unset |
| 2 | `npm run step2:hbar` | stub resource server + `createClientHederaSigner`, 0.01 HBAR, prints wire header names and the Mirror Node result |
| 3 | `npm run step3:usdc` | same with 0.01 USDC, after checking payer and payee can hold the token |
| 4 | `npm run step4:threshold [-- --hbar-only]` | generates `lab`, `policy`, `refund` keys, creates the 2-of-3 account with 1 HBAR, associates USDC (lab + policy sign), moves 0.20 USDC in; `--hbar-only` skips both USDC parts; with `GRANT_ACCOUNT_ID` already set it reuses that account |
| 5 | `npm run step5:two-sig [-- <facilitator url>] [-- --hbar]` | builds the payment by hand, lab signs, bytes hop, policy co-signs, `/verify`, `/settle`, Mirror Node, timings |
| 5b | `npm run step5:two-sig-server [-- --hbar]` | the same two-signature payment through the stub server and the library's HTTP client |
| 6 | `npm run step6:inspect [-- --hbar]` | prints the co-signer inspection of an unsigned, lab-signed and lab+policy-signed payment; runs offline with throwaway keys if no grant exists |
| 6b | `npm run step6:tamper` | builds a lab-signed payment, rewrites one of the seven node copies (payee, amount, unknown field) and re-signs it with the lab key; exits non-zero unless `inspectTransactionBytes` refuses every tampered case and accepts the control; offline |
| 7 | `npm run step7:negative [-- --hbar]` | lab-only and lab+outsider payments to `/verify` on every hosted facilitator (and the local one if configured); never settles |
| 9 | `npm run step9:policy-first [-- <facilitator url>]` | recommended flow: the policy side builds, freezes and signs the payment, the lab side inspects it (node copies, payee, amount, asset, fee payer, single debit from the grant) and countersigns; first checks offline that the lab refuses five mismatching policy payments; then `/verify`, `/settle`, Mirror Node, timeline; HBAR |
| 10 | `npm run step10:nested-key` | T11 stage 0: creates an account with the nested key `policy AND (lab OR refund)` and one automatic association, funds 0.05 USDC, pays 0.01 USDC through Blocky402 (policy builds, lab countersigns), sends policy-only, lab-only and lab+refund payments to `/verify` only, refunds the rest to the operator signed by policy and refund; exits non-zero unless all three are cleanly rejected; with `NESTED_GRANT_ACCOUNT_ID` set it reuses that account |
| fallback 2 | `npm run facilitator:local`, then `X402_FACILITATOR_URL=http://127.0.0.1:4022 LOCAL_FACILITATOR_URL=http://127.0.0.1:4022` before steps 5 and 7 | local facilitator from `@x402/hedera/exact/facilitator`, operator as fee payer |
| fallback 3 | `npm run fallback:spend` | two-signature top-up of a single-key spend account, then an unchanged single-key x402 payment; prints the extra time |

`npm run typecheck` runs `tsc`.

## Files

- `src/inspect.ts`: `inspectTransactionBytes(bytes, namedKeys)`, the reusable co-signer check (transaction ID account, valid start, validity window, nodes, debits and credits, which named keys signed every node body). It first calls `assertIdenticalNodeCopies`.
- `src/node-copies.ts`: `assertIdenticalNodeCopies(bytes)` refuses unless every node copy is byte-identical apart from `nodeAccountID`, compared on the raw bytes.
- `src/payment-request.ts`: `PaymentRequest` (grant, payTo, amount, asset, feePayer) and `buildFrozenTransfer`, shared by both signing orders.
- `src/policy-builder.ts`: `buildAndSignAsPolicy(request, policyKey, client)`, the policy side of the recommended flow.
- `src/lab-countersign.ts`: `countersignAsLab(bytes, request, grantKeys, labKey)` runs `inspectTransactionBytes`, checks the bytes match the request, then signs with the lab key; refuses with `TransactionRefusedError`.
- `src/policy-cosigner.ts`: bytes in, bytes out; adds a signature to bytes built elsewhere (used by the lab-builds order in steps 5, 5b and 8, and by the lab in step 9).
- `src/grant-payment.ts`: builds the transfer the way `createClientHederaSigner` does (transaction ID for the facilitator's fee payer, `freezeWith(Client.forTestnet())`).
- `src/stub-server.ts`, `src/pay-through-server.ts`: x402 resource server on `node:http` and the paying client. The stub provider serves the answer and the `PAYMENT-RESPONSE` receipt only after the Mirror Node reports the payment `SUCCESS`.
- `src/timeline.ts`: per-payment timestamps (valid start, first signature, settle response, consensus, Mirror confirmed). Steps 2, 5 and 5b print them.
- `src/facilitator.ts`, `src/mirror.ts`, `src/token-association.ts`, `src/env.ts`: helpers.
