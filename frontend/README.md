# Probono frontend plan

Probono lets donors fund research computing. A lab receives a grant budget it can spend on model calls from approved providers. On the public grant page, anyone can follow a research request from funding to payment, inspect the receipt, and open the final report.

The static landing page will live at `probono.<tld>` and the platform at `platform.probono.<tld>`. Until we choose a domain, both run on Cloudflare `*.workers.dev` addresses.

## Scope and language

Keep frontend code, configuration, plans and decisions in `frontend/`. Use the rest of the repository as a reference for APIs and project context. The frontend team owns:
- the browser experience;
- read integrations;
- lab sign-in and applications;
- the ENS namespace;
- site deployment.

Service owners handle indexing, agent execution and transfers.

Write all project documentation, task descriptions, demo materials and user-facing copy in English.

## Landing page and platform

| Site | Route | What visitors can do |
| --- | --- | --- |
| Landing | `/` | Follow three short steps explaining who pays for compute and where the funds go. Open the platform, or follow a second link to a real grant once one is available. The page works on mobile and with JavaScript disabled. |
| Platform | `/` | Browse indexed grants, see their budgets and statuses, and open the provider directory, donor view or lab view. |
| Platform | `/grants/:grantId` | Read the task, plan, funding and spending deadlines. Inspect contributions, remaining balance and refunds. Expand a payment to check the provider and follow its payment and receipt links to HashScan. Open the published report and see its hash. |
| Platform | `/providers` | Look up each provider's ENS name and see its current endpoint, model from the manifest, Hedera payment account and status. Show the reason for delisting when the source provides it. |
| Platform | `/lab` | Connect a Hedera wallet and apply for a lab name. Follow the application until the name is issued, then choose to work in the browser or run an agent (plugin settings and first run). |
| Platform | `/labs/:ensName` | See a lab's grants, reserved, spent and refunded amounts, and calls per provider and model. The page is public, and a signed-in owner lands here. |
| Platform | `/donor` | For a donor with an agent: funded requests from its `grant.funding` messages with the five checks, swap decisions, the policy hash, and the agent account's balances. Build the two files the donor agent reads (`mandate.json`, `treasury-policy.json`). |
| Platform | `/donor/apply` | Apply for a donor name under `donors.probono.eth`, signed with the wallet like a lab's. `/providers/apply` does the same for a provider name. |
| Platform | `/decisions/:decisionId` | Inspect an HBAR-to-USDC swap proposal on one screen. Show the amount, quote, slippage limit, reason and verdict. Link the HCS decision record and any executed swap to HashScan. For a rejected proposal, name the rule that failed. |
| Platform | `/lab/workspace` | A lab whose name points to the wallet's account works without an agent: sign in to the web runner, open a grant with live quotes, upload the spec, publish the request from the wallet, make paid calls, publish the report and result. |
| Platform | `/grants/:grantId` (fund) | While a grant is open: read the four request checks, then fund it in USDC from the wallet, swapping HBAR for USDC on the team's SaucerSwap pool if needed. Check the report's hash in the browser. |
| Platform | `/donor/contributions` | The connected wallet's contributions and refunds across all grants, from the ledger. |
| Platform | `/owner` | The owner of an agent account withdraws everything or revokes the agent's key from the wallet. |
| Platform | `/connect/:code` | Connect an agent: after `probono connect`, the wallet creates the agent's account (key "agent or wallet", 1 to 20 HBAR) in one transaction, the page hands it to the pairing and, for labs and providers, applies for the agent's name. |

The donor view displays the agent's recorded result for each check:
- the lab's ENS name and account;
- the grant account key;
- provider eligibility;
- the budget against the plan and live quotes;
- the request against the donor's mandate.

## Code organization

Use Vite, React, strict TypeScript, React Router, TanStack Query, viem, Zod, CSS Modules and Biome. The platform is deployed on Cloudflare Workers, uses D1 for storage, and handles wallet sign-in through Reown AppKit. The landing page has an HTML entry point, and the platform has a React entry point. Shared CSS variables define colors, typography, spacing and focus styles. For versions, reasons and alternatives, see the [stack, hosting and sign-in decision](docs/decisions/2026-12-03-frontend-stack.md).

Group platform code by user task. Keep the page, components, queries and tests that change together in the same feature. The first release uses this layout under `frontend/`.

```text
landing/index.html          Static landing page
platform/index.html         React platform entry point
platform/src/app/           Router, navigation and QueryClient
platform/src/features/      grants/, providers/, labs/, donor/, decisions/
platform/src/integrations/  Indexer, ENS and Hedera wallet clients, response validation
platform/src/shared/        Amount formatting, transaction IDs and explorer links
platform/worker/            Worker API: sign-in, sessions and lab applications (D1)
styles/                     CSS variables shared by the landing page and platform
docs/design/                Brand guide, logo assets and token preview
```

- **Data fetching.** The grant page reads a feature query. The indexer client validates the response with Zod. TanStack Query caches it by grant ID and polls while the page is open. If a refresh fails, show the last update time and a retry button. Keep filters and the selected grant in the URL and drafts in form state.
- **Payments.** Read amounts as strings in the asset's smallest unit, with the asset identifier and decimal precision. Format them with viem's `formatUnits`. Key each payment row by its Hedera transaction ID so repeat responses update the same row. Convert Mirror Node IDs (`0.0.x-sss-nnn`) to the HashScan form (`0.0.x@sss.nnn`) in `shared/`. Use indexer statuses and totals. Show reserved funds, confirmed spending and refunds separately.
- **ENS.** Discover provider names from `LabelRegistered` events in the `providers.probono.eth` subregistry on Sepolia. Then read their current records through the Universal Resolver. Read addresses, statuses and directory membership at runtime. Historical payments show the name, account and ENS block the signer recorded at payment time. The directory shows the provider's current records. Addresses and starting blocks are in the [decision](docs/decisions/2026-12-03-frontend-stack.md#ens).
- **Lab access.** A lab's access is its ENS name under `labs.probono.eth`, holding its agent's Hedera account. The platform never grants tokens or holds keys. The lab owner signs in with a Hedera wallet and applies. An admin approves with `scripts/approve-lab`, which issues the name. The platform then shows non-secret plugin settings.
- **Agent handoff.** Until the agent owners agree on a direct integration, let users copy a task or mandate into the plugin. They can look up the resulting grant or decision by ID. Show "Published" only after the source confirms publication. Key custody and transaction signing stay with their owners.

## Run locally

```bash
cd frontend
nvm use                                  # Node 22
npm ci
npm approve-scripts esbuild workerd      # if npm blocks their install scripts
npx playwright install chromium          # once, for the smoke suite
cp .env.example .env.local

npm run dev:landing                      # http://localhost:5173
VITE_MOCKS=1 npm run dev:platform        # http://localhost:5174 with sample data
npm run preview:platform                 # built platform behind the Worker (wrangler dev)
npm run check                            # typecheck, Biome, Vitest and both builds
npm run e2e                              # Playwright smoke suite, desktop and mobile
```

## CI and deploys

[`.github/workflows/frontend.yml`](../.github/workflows/frontend.yml) runs on every change under `frontend/`:

- **Every PR and push to `main`:** `npm run check` and the Playwright smoke suite.
- **PRs from this repository:** both Workers get a preview version under the alias `pr-<number>`. A bot comment links `https://pr-<n>-probono-landing.dadlidursl.workers.dev` and the matching platform URL. Previews never replace production.
- **Push to `main`:** deploy the platform, then the landing page, then smoke-check the public URLs.

**Public URLs.** The landing page is at `https://probono-lab.app` (also `www.probono-lab.app`) and the platform at `https://platform.probono-lab.app`, on the `probono-lab.app` zone in the same Cloudflare account. These custom domains were attached to the `probono-landing` and `probono-platform` Workers through the dashboard (Workers custom domains), not in `wrangler.jsonc`: the CI token has Workers permissions only, and a deploy that declared routes would need zone permissions. The `*.dadlidursl.workers.dev` addresses stay up for previews and as a fallback. Still to do in the dashboard: a Redirect Rule from `www.probono-lab.app` to the apex. Every production build must use the new URLs (`PROD_*` in the workflow), or the landing page's links fall back to workers.dev.

The public build settings (live data only, `VITE_MOCKS=0`, the public indexer URL) live in the workflow's `env`. The platform API address comes from the repository variable `PLATFORM_API_URL`; until it is set, the browser flows show that the service is not configured. Deploys need `CLOUDFLARE_API_TOKEN` (Workers edit, one account) and `CLOUDFLARE_ACCOUNT_ID` as secrets of the `CLOUDFLARE` GitHub environment; without them the preview and deploy jobs skip with a notice.

## First integration

Agree on HTTP endpoints and response formats with each service owner, using one real example.

| Owner | What the frontend needs | Acceptance check |
| --- | --- | --- |
| Indexer | Grant lists and details, contributions, spending, decisions, receipts and results. Lab usage by ENS name (`/labs/:ensName/usage` or a filter on `/grants`). CORS for the platform and preview origins. The planned grant lifecycle is `open → active → closed`, or `open → refunded` if funding falls short. Payment states are `authorised`, `settled`, `matched`, `unmatched` and `expired`. Confirm the contract with the owner, because the indexer README still lists `requested` and `funded`. | Check a partially funded grant's state, a real payment's amount and ID, its HCS record and the result link. Surface a late or missing receipt on the grant page. |
| ENS (frontend) | Parent name, subregistry addresses and starting blocks are recorded in the decision. Still needed: the `approve-lab` script and a live provider name. | A newly published provider name appears without redeploying the platform. Check a live record and the UI during an RPC failure. |
| Agent owners | Task and mandate formats, the handoff method, and the published grant or decision ID. Plan details and results for all five donor checks. An `init` command that prints the agent account ID. The `.env` format for the settings block. An agent key that includes the owner's key. | Apply with a real agent account, receive a name, paste the settings into the plugin, then find the published grant in the platform. Label the plan as a draft until publication. |

Use MSW only when `VITE_MOCKS=1`, which is set for local dev and tests; previews and production run on live data. Sample data is labelled with a visible banner. The public demo reads live sources and shows an error when they are unavailable. The landing page links directly to the platform URL for its environment.

## Delivery milestones

Frontend milestones follow the project plan's M0 to M6 (Belgrade time). The coding window is Thu, Dec 3 at 18:00 to Sun, Dec 6 at 18:00. Every milestone ends in a demo on the public URL.

| Milestone | Done by | Frontend work | Acceptance check |
| --- | --- | --- | --- |
| M0 · Skeleton | Thu 24:00 | Deploy the landing page and the platform shell to Cloudflare `*.workers.dev`. | A visitor goes from the public landing page to the platform. A direct grant link opens after a reload. |
| M1 · One paid call | Fri 15:00 | Grant page and payment row, first from a sample response, then from the indexer. | A real testnet payment shows its amount and receipt state and opens in HashScan on the public page. |
| M2 · Lifecycle with names | Sat 11:00 | Grant list, funding progress through activation, and the provider directory resolved live from ENS, including `status`. | In a fresh session, the directory shows live ENS records with no hard-coded values, and a request reaches `active`. A partially funded grant shows as `open`. |
| M3 · Treasury decision | Sat 18:00 | Donor view and the decision page. | An approved swap with its SaucerSwap transaction and a rejected proposal with its failed rule, both from live HCS data. |
| M4 · Agents and a result | Sat 24:00, feature freeze | Grant completion, the report and its hash, remaining balance and refund. Mobile layout and landing page finished. Replace the landing page's example content (the "Grant 0142" trail and the three grant cards) with a real grant. | A visitor reaches a real grant from the landing page and opens its literature-summary report. |
| M5 · Stretch | Sat, spare capacity only | Delisted providers in the directory, provider books, and lab sign-in and applications if the team approves them. | Only what works by the freeze stays in the demo. |
| M6 · Ship | Sun 17:00 | Rehearsal from 09:00 on the public URL in a fresh browser session; video 12:00 to 16:00. | Directory, request, decision, payment and receipt, then the report, within four minutes. |

If the swap or report is unavailable at the freeze, show the last confirmed step and remove claims about the unavailable feature from the landing page.

## Project workflow

- **Board.** Use Backlog → Ready → In progress → Review → Done. Each card describes one user action, its data source, dependencies and an observable acceptance check. For an external dependency, name its owner and the sample response needed to proceed.
- **Changes.** Use one branch from `main` and one small PR per task. For UI work, include a preview URL, the route and screenshots at mobile and desktop sizes. Agree on API contract changes with the source owner and record frontend decisions in `frontend/docs/decisions/`.
- **Before merge.** Run the type checker, Biome and production builds. Use Vitest for amounts, status mapping and transaction IDs. Use the Playwright smoke suite for the landing-to-grant journey, a direct grant URL and the report link. Check loading, empty, error and retry states. Walk through the main flow with a keyboard.
- **Integration acceptance.** On the public URL, verify at least one record against ENS or HashScan with the source owner. A milestone using sample data stays in progress until its live integration passes.
- **Secrets.** Never put the ENS admin key, agent keys or any private key in a Worker, the browser bundle or git. `VITE_*` values are public.
