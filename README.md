# Probono: agentic research grant market

Donors fund AI compute for research labs, and no lab ever holds spendable money. A lab's agent posts a request, donors' agents check and fund it, and the budget can buy inference only from named providers.

Full design: [Agentic research grant market system architecture.md](./Agentic%20research%20grant%20market%20system%20architecture.md)

## Repository layout

| Folder | What lives here | Stack | Owner |
| --- | --- | --- | --- |
| [`frontend/`](./frontend) | Landing page and platform: grant page, provider directory, lab sign-in and applications, donor view | Vite, React, TypeScript, Cloudflare Workers | Frontend engineer |
| [`backend/`](./backend) | Server-side services: policy signer, auditor, provider gateway, simple adapter, indexer, platform API, web runner | Go; the policy signer is TypeScript | Go engineer, Nikolay (policy signer) |
| [`agents/`](./agents) | What runs on an agent's machine: the tools library and `probono` CLI, the grant tools MCP server, the Claude Code / Codex plugins | TypeScript | Nikolay |
| [`packages/`](./packages) | Code shared by every component: message schemas, config, validation, for TypeScript and Go | TypeScript, Go | Everyone |
| [`ens/`](./ens) | ENSv2 namespace on Sepolia: labs, donors, providers | ENS | Frontend engineer |
| [`spikes/`](./spikes) | Throwaway experiments for the technical risks | — | Everyone |
| [`docs/`](./docs) | Decisions, Hedera ledger setup, notes | Markdown | Everyone |
| [`deploy/`](./deploy) | Deploy: the backend to Dokploy ([`deploy/dokploy`](./deploy/dokploy)), the old netcup/Coolify stack, the local stack | Compose, GitHub Actions | Everyone |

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
