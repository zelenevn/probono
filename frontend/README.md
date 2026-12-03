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
| Platform | `/lab` | Sign in with a Hedera wallet, apply for a lab name, and follow the application from submission to an issued ENS name. Once the name exists, copy the plugin settings. Describe a task and copy it into the plugin. |
| Platform | `/labs/:ensName` | See a lab's grants, reserved, spent and refunded amounts, and calls per provider and model. The page is public, and a signed-in owner lands here. |
| Platform | `/donor` | Set research fields, a per-grant cap and a total budget. Find the agent account to fund with HBAR, inspect funded requests, and review the agent's five checks. Explain alongside the checks that the agent cannot assess scientific merit. |
| Platform | `/decisions/:decisionId` | Inspect an HBAR-to-USDC swap proposal on one screen. Show the amount, quote, slippage limit, reason and verdict. Link the HCS decision record and any executed swap to HashScan. For a rejected proposal, name the rule that failed. |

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

## First integration

Agree on HTTP endpoints and response formats with each service owner, using one real example.

| Owner | What the frontend needs | Acceptance check |
| --- | --- | --- |
| Indexer | Grant lists and details, contributions, spending, decisions, receipts and results. Lab usage by ENS name (`/labs/:ensName/usage` or a filter on `/grants`). CORS for the platform and preview origins. The planned grant lifecycle is `open → active → closed`, or `open → refunded` if funding falls short. Payment states are `authorised`, `settled`, `matched`, `unmatched` and `expired`. Confirm the contract with the owner, because the indexer README still lists `requested` and `funded`. | Check a partially funded grant's state, a real payment's amount and ID, its HCS record and the result link. Surface a late or missing receipt on the grant page. |
| ENS (frontend) | Parent name, subregistry addresses and starting blocks are recorded in the decision. Still needed: the `approve-lab` script and a live provider name. | A newly published provider name appears without redeploying the platform. Check a live record and the UI during an RPC failure. |
| Agent owners | Task and mandate formats, the handoff method, and the published grant or decision ID. Plan details and results for all five donor checks. An `init` command that prints the agent account ID. The `.env` format for the settings block. An agent key that includes the owner's key. | Apply with a real agent account, receive a name, paste the settings into the plugin, then find the published grant in the platform. Label the plan as a draft until publication. |

Use MSW only when `VITE_MOCKS=1`, which is set locally and in previews. Previews label sample data with a visible banner. The public demo reads live sources and shows an error when they are unavailable. The landing page links directly to the platform URL for its environment.

## Delivery milestones

Start with one complete landing screen so the team can work on the first payment flow on day one.

| Milestone | Work | Acceptance check |
| --- | --- | --- |
| 1 · Thu, Dec 3 | Set up the landing page, platform shell, shared styles, Workers, previews and routes. Agree on a sample payment with the data team. Smoke-test ENS and Hedera sign-in. | A visitor can go from the landing page to the platform using the URL set by env. A direct link to a grant still opens after a reload. `getEnsText` returns a live ENSv2 record. A HashPack signature verifies in the Worker. |
| 2 · Thu, first payment | Build the grant page and first payment row against a sample response, then connect the indexer. | A visitor sees a real testnet payment, its amount and receipt state, and opens the same transfer in HashScan. If integration slips, finish it first on Friday. |
| 3 · Fri, Dec 4 | Build the grant list, live provider directory and funding progress through activation. | In a fresh session, a visitor can see live ENS records and follow a request through to an active grant. A partially funded grant shows as `open`. |
| 4 · Sat, by 15:00 | Build lab sign-in, the application and its status, `approve-lab`, the lab usage page, the donor view and the decision page. Split this into separate cards. | A lab applies, is approved and sees its issued name and plugin settings. Open an approved swap with its transaction and a rejected proposal with its reason, both from live data. |
| 5 · Sat, by 22:00 | Show grant completion, the report, remaining balance and refund. Finish the mobile layout and landing page. | A visitor can reach a real grant and open its final report from the landing page. Freeze the demo scope. |
| 6 · Sun, Dec 6 | Rehearse on the public URL in a fresh browser session. | Show the directory, request, decision, payment and receipt, then open the result within four minutes. |

Provider applications, provider audits and the provider revenue view are stretch work. If the swap or report is unavailable at the demo freeze, show the last confirmed step and remove claims about the unavailable feature from the landing page.

## Project workflow

- **Board.** Use Backlog → Ready → In progress → Review → Done. Each card describes one user action, its data source, dependencies and an observable acceptance check. For an external dependency, name its owner and the sample response needed to proceed.
- **Changes.** Use one branch from `main` and one small PR per task. For UI work, include a preview URL, the route and screenshots at mobile and desktop sizes. Agree on API contract changes with the source owner and record frontend decisions in `frontend/docs/decisions/`.
- **Before merge.** Run the type checker, Biome and production builds. Use Vitest for amounts, status mapping and transaction IDs. Use the Playwright smoke suite for the landing-to-grant journey, a direct grant URL and the report link. Check loading, empty, error and retry states. Walk through the main flow with a keyboard.
- **Integration acceptance.** On the public URL, verify at least one record against ENS or HashScan with the source owner. A milestone using sample data stays in progress until its live integration passes.
- **Secrets.** Never put the ENS admin key, agent keys or any private key in a Worker, the browser bundle or git. `VITE_*` values are public.
