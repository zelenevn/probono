# Backend: server-side services

**Owner:** Go engineer; the policy signer: Nikolay
**Stack:** Go; the policy signer is TypeScript on Node 22.18 or later

| Service | Purpose |
| --- | --- |
| [`policy-signer/`](./policy-signer) | Holds the policy and refund keys; opens grant accounts; decides and signs each payment from a grant; returns unspent USDC when a grant ends. TypeScript |
| [`auditor/`](./auditor) | Re-runs sampled calls on reference weights, keeps provider ratings, delists |
| [`provider-gateway/`](./provider-gateway) | What a provider installs in front of its model: OpenAI-compatible endpoint behind x402, forwards paid requests to the provider's upstream |
| [`simple-adapter/`](./simple-adapter) | Optional upstream for a provider gateway that serves Anthropic/OpenAI models; no payments (demo only) |
| [`indexer/`](./indexer) | Derives grant state and ledgers from the Mirror Node, serves the API |
| [`platform-api/`](./platform-api) | Registration for labs, donors and providers, settings for the plugin, the checks on a grant request, public hosting for specifications and reports; holds no key. TypeScript |
| [`web-runner/`](./web-runner) | Lets a lab signed in with a wallet open grants and make paid model calls from a browser; keeps each such grant's lab key. TypeScript |

## Run a provider node locally

[`docker-compose.yml`](./docker-compose.yml) runs the provider gateway in front of the simple adapter:

```sh
cd backend
docker-compose up -d --build      # with Colima: docker-compose --context colima up -d --build
docker-compose logs -f
docker-compose down
```

- It needs `simple-adapter/.env`, `provider-gateway/.env` and `provider-gateway/prices.json`; see each folder's `.env.example` and `prices.example.json`.
- In `provider-gateway/.env`, `PROVIDER_GATEWAY_UPSTREAM_KEY` must equal the adapter's `SIMPLE_ADAPTER_SECRET`. Compose sets the upstream URL, the listen addresses and the price file path itself.
- The gateway is on `127.0.0.1:8083` and the adapter on `127.0.0.1:8085`; both have Swagger UI at `/docs`.
- The adapter is built one compile job at a time and needs a builder with at least 4 GB of memory.

The x402 reference implementation is TypeScript. If the 402 handshake in Go is too slow to build, put a small TypeScript proxy in front (risk 2).
