# Provider gateway is what we build; upstreams belong to the provider

**Date:** 2026-12-04

**Updated 2026-12-04**, when the gateway was built (T06c): one upstream per gateway instead of a model-to-upstream map, the gateway's decisions on prices, asset, wire format and settlement added, and receipts and the manifest marked as not built yet. See the [gateway's README](../../backend/provider-gateway/README.md).

## Decision

- We build one component for the supply side: the **provider gateway** (`backend/provider-gateway`). A provider installs it in front of its own model.
- The provider gateway answers 402 with the price, verifies and settles the x402 payment through a facilitator, forwards the paid request to the provider's upstream and returns the answer in the OpenAI-compatible format. Posting `usage.receipt` and serving the manifest belong to it too, but are not built yet (T07).
- An **upstream** is any OpenAI-compatible server on the provider's side. It knows nothing about payments, and we do not build it. Examples:
  - a model server with open weights, such as Ollama or vLLM;
  - a third-party API, such as OpenRouter or a vendor's own endpoint;
  - the **simple adapter** (`backend/simple-adapter`), kept as an optional upstream for Anthropic and OpenAI. It has `GET /v1/models`, so the gateway can learn its model names.
- **One upstream per gateway**, set by `PROVIDER_GATEWAY_UPSTREAM_URL`. The gateway reads the upstream's models from its `GET /models` and sells a model only if its price file has a price for it. A provider with several upstreams runs several gateways, or an upstream that routes by model name, such as the simple adapter or a third-party API.
- **Full OpenAI pass-through.** The gateway forwards the request body as sent and reads only `model`, the output limit, `stream` and `n`. With no output limit it adds the top tier's `max_tokens`. It refuses `n` above 1 and any body two JSON parsers could read differently.
- **Prices in a JSON file**, a fixed amount per request by output-size tier. Prices will later come from the manifest or a provider tool.
- **Asset:** HBAR (`0.0.0`, amounts in tinybars) by default. A config value switches it to a token ID such as USDC.
- **Wire format:** x402 v2, as measured in [0001](./0001-x402-payer.md). Facilitator: Blocky402 by default.
- **Settle after the upstream answers**, so a failed call is not charged. Once the upstream has answered, the caller is charged even if it disconnects.
- **Answer only after the Mirror Node shows `SUCCESS`** with the expected transaction ID, payee and amount, as 0001 requires.
- The gateway holds no Hedera key. It names the payee account; the facilitator's fee payer submits and pays the fee.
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
- One upstream keeps the gateway's config to a URL and a key. A model map would duplicate what the upstream already lists, and routing by model is something upstreams such as the simple adapter or an aggregator already do.
- Settling after the upstream answers means a caller never pays for an upstream failure. The cost is that the model runs before the payment is final, and the upstream call must fit in the transaction's validity window: about 112 s after the caller signs (0001), so the upstream timeout defaults to 75 s.
- A settle response does not prove consensus (0001, "Timing and validity window"), so the Mirror Node is the last gate before the answer.

## Consequences

- Payment, receipts and the manifest are built once, in the provider gateway (T06c, T07). Payment is built; receipts and the manifest are not.
- A caller can be charged without getting the answer: when the settle fails halfway, or the Mirror Node shows the payment only after the gateway stopped waiting. The gateway withholds the answer and logs the transaction ID; there is no refund path yet.
- Every paid call waits about 3 to 4.5 s for the Mirror Node (0001), and streaming is buffered: the caller gets the whole stream after the payment is confirmed.
- The replay guard is in memory: a gateway runs as one process, since replicas would not share it, and a restart forgets it.
- Every provider keeps its own ENS name, payee account and receipts. Labs call each provider directly by its name.
- When the upstream is a paid API, its key sits in the gateway's config, in a public-facing process. The gateway must keep it out of responses and logs. It does so by not following redirects, replacing the key in upstream bodies, never returning an upstream 401 or 403 body, and never putting a response body in an error. The simple adapter avoids the question by holding vendor keys in a private process.
- Audit depends on the upstream. Only a provider on the pinned open-model stack can be audited. A provider on a vendor or aggregator upstream is listed as unaudited, and which model served a call is its own claim.
- The "one maker, no resellers" rule in [0002](./0002-simple-adapter-internal-upstream.md) now holds only inside the simple adapter.
- Anyone who has set `VENDOR_GATEWAY_*` variables must rename them.

## Open

- Whether model responses are also written to a Hedera topic. The architecture doc returns the response over HTTP and posts only `usage.receipt` to the receipt log: hashes and counts, under 1 KB, on a public topic.
- What the manifest says about an upstream that cannot be reproduced.
- Whether a gateway that sells vendor models accepts payments only from grant accounts of screened labs.
- Where prices come from once the manifest exists, and whether the price file stays as an override.
- How a caller is refunded when it paid and the answer was withheld.
- Whether the replay guard needs to survive a restart or be shared between replicas.
