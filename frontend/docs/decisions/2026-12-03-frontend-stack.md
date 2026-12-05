# Frontend stack, hosting and lab sign-in

- **Date:** December 3, 2026
- **Status:** Accepted. The Hedera wallet sign-in and lab applications still need the team's agreement (see [Open items](#open-items)).

## Context

The hackathon demo is on Sunday, December 6. One frontend engineer builds a static landing page and a read-mostly web platform. Money, keys and transaction signing stay with the lab, donor and provider agents (`agents/`) and the Go services (`backend/`). The platform never holds a private key. ENS names on Sepolia identify every party, and the `providers` namespace is the payee allowlist.

## Sites

Keep both sites in `frontend/` with one npm package, Vite and shared CSS variables. Each site has its own build and release, so either one can be rolled back on its own during the demo freeze.

| Site | Source | What it serves |
| --- | --- | --- |
| `probono.<tld>` | `frontend/landing/`, HTML and CSS | A static landing page that works without JavaScript. The absolute platform URL is set at build time from `VITE_PLATFORM_URL`. |
| `platform.probono.<tld>` | `frontend/platform/`, React and TypeScript | The single-page platform and a small API for sign-in and lab applications. |

Until we buy a domain, both sites run on Cloudflare's free `*.workers.dev` addresses. If the team wants a custom domain for the submission, buy it through Cloudflare Registrar so DNS sits next to the Workers.

## Stack

| Choice | Reason |
| --- | --- |
| Vite 8, React 19, TypeScript 6 (strict) | Fast builds, and the landing page and platform share one toolchain. TypeScript 7 (the Go compiler) is skipped for the hackathon to avoid tooling surprises. |
| React Router 8 in declarative mode | Each grant, decision and lab gets a permanent URL. Feature queries handle data fetching. [React Router modes](https://reactrouter.com/start/modes) |
| TanStack Query 5 and Zod 4 | Query handles caching, polling and retries. Zod validates indexer responses as they enter the app. Amounts arrive as strings matching `^\d+$` and become `bigint`. |
| viem 2 (at least 2.48.8) | Reads ENSv2 events and records on Sepolia, and formats amounts with `formatUnits`. |
| CSS Modules and shared CSS variables | Pages own their styles. `frontend/styles/` holds the tokens used by both sites. No Tailwind and no component library. See [Styling](#styling). |
| Reown AppKit with the `hedera` adapter | Connects HashPack, Kabila or Dropp for sign-in. See [Lab sign-in and applications](#lab-sign-in-and-applications). |
| Biome | One dependency for linting and formatting. |
| Vitest 5, MSW 3 and Playwright | Vitest covers amounts, statuses and transaction IDs. MSW replays agreed responses in previews. One Playwright smoke suite covers the landing-to-grant journey, a direct grant URL after reload and the report link. |
| Node 22 LTS and npm | Pinned with `.nvmrc` and `engines`. |

The platform has no wallet for signing transactions, so there is no wagmi or WalletConnect signing flow. The Hedera wallet only signs a sign-in message.

## Styling

| Layer | Where | Rules |
| --- | --- | --- |
| Tokens | `styles/tokens.css` | Colors for both themes (`light-dark()`), type, spacing, radii, focus. Brand primitives (`--pb-*`) only define other tokens. Loaded once, globally. |
| Base | `styles/base.css` | Reset, body, links, `:focus-visible`, `.mono`, reduced motion, self-hosted fonts. Loaded once, globally. |
| Platform components | `platform/src/**/X.module.css` next to `X.tsx` | Scoped by CSS Modules. Use only `var(--…)`, never raw colors or sizes. |
| Landing | `landing/landing.css` | Plain CSS, no modules, same tokens. |

Page titles use `.pb-title`; feature modules must not redefine title, eyebrow or key/value row styles that exist in components.css.

The visual direction is recorded in [Visual direction](2026-12-03-visual-direction.md).

## Hosting and routing

Each site is a Cloudflare Worker with static assets. The platform Worker sets `not_found_handling = "single-page-application"` in `wrangler.toml`, so a direct link such as `/grants/:grantId` still opens after a reload. The same Worker serves `/api/*` for sign-in and applications and stores data in Cloudflare D1. [Workers static assets](https://developers.cloudflare.com/workers/static-assets/)

## ENS

> **Superseded in part, December 3, 2026.** The team architecture specifies one parent name and one operator-held resolver. Agent names are records on that resolver, with no sub-registries and no subname tokens. Only the operator writes records, and the auditor holds the `status` key role. The platform follows that design. It finds the resolver through the Universal Resolver from the name at runtime, with no stored registry or resolver addresses, which the ENS prize requires. It reads `status` (`active` or `delisted`) for every provider. The sub-registries deployed below stay on chain but are not used. Still open with Nikolay:
> - how the directory recovers readable names from the resolver's events (`TextChanged` carries only the node);
> - whether to use per-name text roles. `PermissionedResolver.authorizeTextRoles(name, key, …)` scopes a role to one name and one key, which the architecture assumed was impossible.


ENSv2 is live on Sepolia, and the Universal Resolver at `0xeEeE…EeEe` resolves through it. viem's built-in `sepolia` chain uses that address, so we never hardcode it. [ENS deployments](https://docs.ens.domains/learn/deployments)

We registered the namespace on December 3, 2026. The admin wallet `0xA166AB3eA874981B6758D110F7640aDa73974824` owns `probono.eth`. Its key stays on the admin's machine and never reaches a Worker, the browser bundle or git.

| Name | Subregistry (PermissionedRegistry) | First block |
| --- | --- | --- |
| `probono.eth` | `0x17435fb8cf14c684178e30618f0df3235e80c873` | 12265021 |
| `labs.probono.eth` | `0x9abde800E56827B814efeb48E1F5B37b34C07A7A` | 12265064 |
| `providers.probono.eth` | `0x875DeBad90393db728783256Bd440b85676007fd` | 12265073 |
| `donors.probono.eth` | Not deployed yet | — |

All four names use the resolver `0xDc976B182674c836472a8b5cf9E7381115CC0dA6`.

- **Provider directory.** The browser reads `LabelRegistered` events from the `providers` subregistry starting at block 12265073. In ENSv2 these events carry the plain label. It then reads each provider's current records through the Universal Resolver in one multicall batch. A new provider appears without a redeploy.
- **RPC.** Use a free Alchemy Sepolia key restricted to the platform and preview origins, with `https://ethereum-sepolia-rpc.publicnode.com` as the keyless viem `fallback` transport (10-second timeout). viem's default Sepolia RPC hangs on `eth_getLogs`, so it is not used. Every `VITE_*` variable ships in the bundle, so the key must be origin-restricted. Public RPCs reject `eth_getLogs` without an address filter and do not keep historical state, so every log query names a subregistry.
- **Events.** `LabelRegistered(uint256 indexed tokenId, bytes32 indexed labelHash, string label, address owner, uint64 expiry, address indexed sender)` and `LabelUnregistered(uint256 indexed tokenId, address indexed sender)` from `IRegistryEvents.sol` in ensdomains/contracts-v2. Verified against our `labs`, `donors` and `providers` registrations.
- **Ownership.** The admin keeps ownership of lab names. A lab's name holds `hedera.account` set to its agent's account. Lab names are not transferred to their labs during the hackathon.

## Lab sign-in and applications

The platform does not grant access to an agent. A lab's access is its ENS name under `labs.probono.eth`. Donor agents check that a request comes from the Hedera account recorded in that name, and the policy signer checks provider names the same way.

1. The lab installs the plugin. Its `init` command creates the agent's Hedera account with a 1-of-2 key (agent key, owner key) and prints the account ID.
2. The lab owner signs in on the platform with a personal Hedera wallet such as HashPack. Accounts with a threshold key cannot sign in.
3. The owner submits an application. It includes the lab name, website, contact email, requested label, agent account ID and a short research description.
4. The Worker checks that the agent account exists and that the owner's key is part of its key, using the Mirror Node.
5. An admin runs `scripts/approve-lab <id>`. The script issues `<label>.labs.probono.eth` with `hedera.account` and `agent-context`, then sets the application status in D1.
6. The platform shows the status and, once the name exists, a copyable block of non-secret plugin settings in `.env` format. These are the role, ENS name, agent account, network, HCS topic IDs, indexer URL and parent name. The platform never creates or displays a private key.

Statuses are `submitted → approved → name_issued`, or `rejected` with a reason. The schema has a `role` field, so provider applications can be added later without a migration.

**Sign-in flow.** Hedera has no sign-in standard, so we follow EIP-4361.

1. The Worker issues an ASCII challenge with the domain, account, nonce, issue time and a five-minute expiry.
2. The wallet signs it with `hedera_signMessage` (HIP-820). Per HIP-820, the wallet prefixes the message with `\x19Hedera Signed Message:\n` and its length.
3. The Worker fetches the account's public key from the Mirror Node and checks the signature with `@noble/curves`. It confirms the signature matches that key; the library's helper does not.
4. The Worker sets a seven-day httpOnly cookie. Nonces, sessions and applications live in D1.

Reown AppKit needs a free Reown project ID with the platform and preview origins allowed. [hedera-wallet-connect](https://github.com/hashgraph/hedera-wallet-connect) · [HIP-820](https://hips.hedera.com/hip/hip-820)

> **Changed, December 5, 2026.** Wallet connection and signed applications are built; sign-in sessions and storage are not. The platform connects HashPack, Kabila or Dropp on Hedera testnet through Reown AppKit with the `HederaAdapter` from `@hashgraph/hedera-wallet-connect` 2.1.3 (`shared/wallet/`). The wallet libraries load with `import()` only when someone clicks Connect, opens an apply screen, or reloads with an open session. A build plugin (`isolateWalletDeps`) gives them their own copies of viem and `@noble/*`, so the other screens' chunks barely change. Labs apply on `/lab` and donors on `/donor/apply` (`<label>.donors.probono.eth`). Before submitting, the wallet signs an EIP-4361-like ASCII message with `hedera_signMessage`. The message holds the domain, role, requested name, applicant and agent accounts, a nonce, a ten-minute expiry and the SHA-256 of the form. The payload `{ role, form, message, signatureMap, accountId }` goes through one module, `features/applications/submit.ts`. It is POSTed to `VITE_APPLICATIONS_URL` when that is set, otherwise to the Worker's `/api/applications`. The Worker checks the shape, logs the payload and answers `202 { status: 'received', id }`. It does not verify signatures or store anything until the backend is decided. The page offers "Copy application" so an admin can process applications by hand. `VITE_REOWN_PROJECT_ID` comes from the repository variable `REOWN_PROJECT_ID`. Without it, Connect stays disabled with a note.

Lab usage data is public. It covers the lab's grants and statuses, reserved, spent and refunded amounts per grant, and calls per provider and model. Anyone can open it at `/labs/:ensName`. Signing in only links the owner to their own page.

## Sample data

MSW loads only through a dynamic `import()` when `VITE_MOCKS=1`. The flag is set locally and in preview builds, never on the public URL. Previews show a visible "Sample data" banner. The public demo reads live sources and shows an error when one is unavailable.

> **Changed, December 3, 2026.** Until the indexer is public, the public platform also runs with `VITE_MOCKS=1` and the visible "Sample data" banner, so the deployed screens can be reviewed. Its `VITE_INDEXER_URL` points to the platform's own `/api/indexer`, never to `localhost`: a public page that calls `localhost` makes Chrome ask for local network access. When the indexer is live, redeploy with `VITE_MOCKS=0` and the real indexer URL; the demo then reads live sources only. The provider directory is the exception: it always reads ENS live, also with `VITE_MOCKS=1`, from the `agent-index` record on `providers.probono.eth` (decision 0002).

> **Changed, December 4, 2026.** The indexer is public at `https://indexer.fluffyliberta.com` for payments and receipts (T09), and previews and production build with it as `VITE_INDEXER_URL`. `/payments` reads `GET /payments` and `GET /receipts` live, also with `VITE_MOCKS=1`: MSW answers only the paths it has handlers for and lets the others through. When the indexer cannot be read, answers with an error or fails the schema check, the page reads the Mirror Node directly and says so. Grants, donors, decisions and lab usage stay sample data or HCS-derived until the indexer serves them, so `VITE_MOCKS=1` stays on the public platform for now.

> **Changed, December 5, 2026.** Previews and production build with `VITE_MOCKS=0` and read live data only: grants and decisions from HCS, payments and receipts from the indexer with the Mirror Node fallback, providers from ENS. Sample data stays for local dev, the local smoke suite and unit tests via `VITE_MOCKS=1`. Screens whose indexer endpoint is not live yet (lab usage, a donor's funding history) show a calm empty state that points to the live grant list or the donor's live swap decisions instead of an error. The landing page keeps its example grant content, labelled "Example", until a real grant replaces it before the freeze, and links only to live platform pages.

## Alternatives considered

- **One site with the platform under `/app/*`.** Rejected because the landing page and platform could not be released or rolled back separately during the demo freeze.
- **Netlify or Cloudflare Pages.** Workers can serve static assets and the sign-in API from one project.
- **Provider list from the indexer.** Rejected so that the directory reads ENS directly and shows that the allowlist lives on chain. It also removes an indexer dependency.
- **`@ensdomains/ensjs` or the ENSNode API.** ensjs adds weight, and its ENSv2 support is unverified. ENSNode is experimental.
- **Sign-In with Ethereum.** It fits ENS ownership better, but lab owners already hold Hedera wallets. Ethereum sign-in would add a second wallet to the flow.
- **Lab signing in the browser.** Rejected because agent keys stay with the plugin.

## Open items

- **Team:** agree on Hedera wallet sign-in and lab applications as described above.
- **Agents (Nikolay):** the plugin `init` command, the `.env` format for the settings block, and an agent key that includes the owner's key.
- **Indexer:** a usage endpoint (`/labs/:ensName/usage` or a filter on `/grants`), CORS for the platform and preview origins, and agreed grant statuses. The indexer README still lists `requested` and `funded`.
- **Verify on day one:**
  - how the Mirror Node returns a key list (expected `ProtobufEncoded`);
  - whether ECDSA message signatures are hashed with keccak256;
  - one HashPack sign-in against the Worker.
- **Later:**
  - deploy a subregistry for `donors.probono.eth`;
  - a lab-signed ENS record proving the name-to-account link without trusting the admin, after milestone 5 if there is time.
