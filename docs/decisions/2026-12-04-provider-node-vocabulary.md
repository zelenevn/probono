# Provider node vocabulary: provider gateway, upstream, vendor adapter

**Date:** 2026-12-04

## Decision

The backend uses these terms. They name the parts of what the architecture doc calls a provider node; the contract a provider shows to labs does not change.

- **Provider node**: one whole component that sells inference. It has its own ENS name, Hedera account and endpoint, and consists of a provider gateway and an upstream.
- **Provider gateway**: the entry part. It answers 402 with the price, verifies and settles the payment through the facilitator, posts `usage.receipt` and serves the manifest.
- **Upstream**: the inference server behind the provider gateway. It speaks the OpenAI-compatible format and knows nothing about payments. There are two types:
  - **model server**: open weights on the operator's own hardware, for example Ollama;
  - **vendor adapter**: the service in `backend/vendor-adapter`, which forwards the request to a vendor API and holds the vendor keys.
- **Vendor**: an outside company whose closed model we reach through its own API: Anthropic, OpenAI.
- **Vendor gateway**: the architecture doc's name for a provider node whose upstream is the vendor adapter. We use it only in that sense.

```
caller ── HTTP + x402 ──▶ [ provider gateway ] ──▶ [ upstream ]
                          └─────────── provider node ─────────┘

upstream:  model server (open weights)   or   vendor adapter ──▶ vendor API
```

The folder `backend/vendor-gateway` is renamed to `backend/vendor-adapter`, and its settings from `VENDOR_GATEWAY_*` to `VENDOR_ADAPTER_*`.

## Why

- "Gateway" was read in two ways: as an entry point in front of inference, and as the doc's provider for closed vendors. The service built under that name was neither, since it has no payment logic.
- The architecture doc describes the vendor gateway as "provider node code, vendor upstream". Naming the two parts makes that split explicit: the payment code is written once and only the upstream differs.

## Consequences

- Payment, receipts and the manifest are built once, in the provider gateway (T06, T07), and serve both upstream types.
- Every provider node keeps its own ENS name, payee account and receipts, whatever its upstream. Labs call each provider node directly by its name.
- Anyone who has set `VENDOR_GATEWAY_*` variables must rename them.
