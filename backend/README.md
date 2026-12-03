# Backend: Go services

**Owner:** Go engineer
**Stack:** Go

| Service | Purpose |
| --- | --- |
| [`policy-signer/`](./policy-signer) | Holds the policy and refund keys; co-signs grant spending; draws audits; refunds at expiry |
| [`auditor/`](./auditor) | Re-runs sampled calls on reference weights, keeps provider ratings, delists |
| [`provider-node/`](./provider-node) | OpenAI-compatible endpoint behind x402 |
| [`vendor-gateway/`](./vendor-gateway) | Internal upstream behind the provider node that serves Anthropic/OpenAI models; no payments (demo only) |
| [`indexer/`](./indexer) | Derives grant state and ledgers from the Mirror Node, serves the API |

The x402 reference implementation is TypeScript. If the 402 handshake in Go is too slow to build, put a small TypeScript proxy in front (risk 2).
