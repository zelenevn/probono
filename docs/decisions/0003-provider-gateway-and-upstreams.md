# Provider gateway is what we build; upstreams belong to the provider

**Date:** 2026-12-04

## Decision

- We build one component for the supply side: the **provider gateway** (`backend/provider-gateway`). A provider installs it in front of its own model.
- The provider gateway answers 402 with the price, verifies and settles the x402 payment through a facilitator, forwards the paid request to the provider's upstream and returns the answer in the OpenAI-compatible format. It also posts `usage.receipt` and serves the manifest.
- An **upstream** is any OpenAI-compatible server on the provider's side. It knows nothing about payments, and we do not build it. Examples:
  - a model server with open weights, such as Ollama or vLLM;
  - a third-party API, such as OpenRouter or a vendor's own endpoint;
  - the **simple adapter** (`backend/simple-adapter`), kept as an optional upstream for Anthropic and OpenAI.
- The gateway maps each model name it sells to one upstream, in its config.
- A **provider node** is the pair of a provider gateway and its upstream, under one ENS name and one Hedera account. It is a deployment, not a codebase, so `backend/provider-node` is removed.
- A **vendor** is an outside company whose closed model is reached through its API: Anthropic, OpenAI. The architecture doc's **vendor gateway** is a provider node whose upstream reaches vendors. It needs no code of its own.

```
caller ── HTTP + x402 ──▶ [ provider gateway ] ──▶ [ upstream ]
                          └─────────── provider node ─────────┘

upstream:  model server  |  third-party API  |  simple adapter ──▶ vendor API
```

Renames in this change:

- `backend/vendor-gateway` becomes `backend/simple-adapter`, and its settings change from `VENDOR_GATEWAY_*` to `SIMPLE_ADAPTER_*`.
- `backend/provider-node` becomes `backend/provider-gateway`.
- Board task T06c covers the provider gateway.

## Why

- "Gateway" was read in two ways: as an entry point in front of inference, and as the doc's provider for closed vendors. The service first built under the name vendor gateway was neither, since it has no payment logic.
- The architecture doc describes the vendor gateway as "provider node code, vendor upstream". So the payment code is the same for every provider and only the upstream differs. Shipping that code as a standalone component lets a provider put it in front of whatever it already runs.
- Which model to serve, and on what hardware or API contract, is the provider's own business.

## Consequences

- Payment, receipts and the manifest are built once, in the provider gateway (T06c, T07).
- Every provider keeps its own ENS name, payee account and receipts. Labs call each provider directly by its name.
- When the upstream is a paid API, its key sits in the gateway's config, in a public-facing process. The gateway must keep it out of responses and logs. The simple adapter avoids this by holding vendor keys in a private process.
- Audit depends on the upstream. Only a provider on the pinned open-model stack can be audited. A provider on a vendor or aggregator upstream is listed as unaudited, and which model served a call is its own claim.
- The "one maker, no resellers" rule in [0002](./0002-simple-adapter-internal-upstream.md) now holds only inside the simple adapter.
- Anyone who has set `VENDOR_GATEWAY_*` variables must rename them.

## Open

- Whether model responses are also written to a Hedera topic. The architecture doc returns the response over HTTP and posts only `usage.receipt` to the receipt log: hashes and counts, under 1 KB, on a public topic.
- What the manifest says about an upstream that cannot be reproduced.
- Whether a gateway that sells vendor models accepts payments only from grant accounts of screened labs.
