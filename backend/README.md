# Backend: Go services

**Owner:** Go engineer
**Stack:** Go

| Service | Purpose |
| --- | --- |
| [`policy-signer/`](./policy-signer) | Holds the policy and refund keys; co-signs grant spending; draws audits; refunds at expiry |
| [`auditor/`](./auditor) | Re-runs sampled calls on reference weights, keeps provider ratings, delists |
| [`provider-gateway/`](./provider-gateway) | What a provider installs in front of its model: OpenAI-compatible endpoint behind x402, forwards paid requests to the provider's upstream |
| [`simple-adapter/`](./simple-adapter) | Optional upstream for a provider gateway that serves Anthropic/OpenAI models; no payments (demo only) |
| [`indexer/`](./indexer) | Derives grant state and ledgers from the Mirror Node, serves the API |

The x402 reference implementation is TypeScript. If the 402 handshake in Go is too slow to build, put a small TypeScript proxy in front (risk 2).
