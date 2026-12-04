# Probono: agentic research grant market

Donors fund AI compute for research labs, and no lab ever holds spendable money. A lab's agent posts a request, donors' agents check and fund it, and the budget can buy inference only from named providers.

Full design: [Agentic research grant market system architecture.md](./Agentic%20research%20grant%20market%20system%20architecture.md)

## Repository layout

| Folder | What lives here | Stack | Owner |
| --- | --- | --- | --- |
| [`frontend/`](./frontend) | Landing page and platform: grant page, provider directory, lab sign-in and applications, donor view | Vite, React, TypeScript, Cloudflare Workers | Frontend engineer |
| [`backend/`](./backend) | Policy signer, auditor, provider gateway, simple adapter, indexer | Go | Go engineer |
| [`contracts/`](./contracts) | Hedera on-ledger setup: grant accounts, HCS topics, USDC association | Hedera | Nikolay |
| [`ens/`](./ens) | ENSv2 namespace on Sepolia: labs, donors, providers | ENS | Frontend engineer |
| [`agents/`](./agents) | Grant tools MCP server and the Claude Code / Codex plugins | TypeScript | Nikolay |
| [`scripts/`](./scripts) | One-off setup and demo scripts | — | Everyone |
| [`spikes/`](./spikes) | Throwaway experiments for the technical risks | — | Everyone |
| [`docs/`](./docs) | Decisions, notes, demo script | Markdown | Everyone |
| [`deploy/`](./deploy) | Deploy to netcup: GitHub Actions to Coolify, compose, deploy script | Shell, Coolify | Everyone |

## Build order

1. Payment spike (`spikes/`)
2. Provider gateway (`backend/provider-gateway`)
3. Policy signer (`backend/policy-signer`)
4. ENS namespace (`ens/`)
5. Tools and plugins (`agents/`)
6. Donor treasury (`agents/`)
7. Indexer, grant page, live demo (`backend/indexer`, `frontend/`)
8. Auditor and rating (`backend/auditor`)
9. Provider agent (`agents/`)
10. Closing: result, refund, `grant.closed`
11. Vendor gateway: a provider gateway with a vendor upstream, for example `backend/simple-adapter`; only if time allows

The demo needs steps 1 to 7.

## Getting started

1. Copy `.env.example` to `.env` and fill in the testnet accounts.
2. Read the README in the folder you own.
3. Never commit keys or `.env`.

## Working together

- Branch from `main`, one branch per task, open a PR for review.
- Commit often: ETHGlobal judges the commit history.
- Write down design changes in `docs/decisions/`.
