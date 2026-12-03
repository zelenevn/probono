# Simple adapter is an optional upstream, not a provider

**Date:** 2026-12-03, renamed and reworded 2026-12-04

## Decision

- The simple adapter is an upstream behind a provider gateway, not a provider of its own. The provider gateway takes the x402 payment and posts the receipt; the adapter only runs the call. Terms: [provider gateway and upstreams](./0003-provider-gateway-and-upstreams.md).
- It is optional. A provider can point its gateway at any other OpenAI-compatible upstream instead.
- The adapter has no payment logic, prices, receipts, manifest or Hedera account. It forwards an OpenAI-compatible request to the vendor and returns the completion with the vendor's token counts.
- It answers only requests that carry a shared secret from the provider gateway and does not listen on the public host.
- It is tracked as its own task, T06b, in M1, ahead of the build order's "only if time allows".
- Vendors: Anthropic (default model `claude-opus-5-5`, effort `low`) and OpenAI through Chat Completions. The allow-list names the vendor of each model.
- The adapter calls each model only through its maker's own API: Claude through the Anthropic API, GPT through the OpenAI API. No resellers or clouds (Amazon Bedrock, Google Vertex, Azure OpenAI and the like). Inside the adapter, model and vendor are one to one, so the model name identifies the vendor, and requests and responses carry no separate vendor field.
- The service was first named vendor gateway, then vendor adapter. The architecture doc uses "vendor gateway" for a whole provider that sells vendor models, so the service is now the simple adapter.

## Why

- One payment per call: if the adapter charged too, a lab would pay twice.
- Vendor keys stay in one process that nothing public can reach. Without the secret, anyone who found the adapter would get the models for free on our key.
- The same model sold through several vendors can differ in version, price, region, data terms and safety settings, and a caller could not tell which vendor served a call. Going only to the maker removes that ambiguity for calls through the adapter.

## Consequences

- Vendor models are not reproducible: no weights hash; Anthropic has no seed and current Claude models reject `temperature`; OpenAI's seed is best effort only. A provider with this upstream cannot pass the "same seed returns the same text" check.
- Such a provider is listed as unaudited, as the architecture doc says for the vendor gateway. Its receipts are checked against the vendor's usage report instead.
- The provider gateway needs the adapter secret in its config.
- Adding a model from another maker means adding that maker's client to the adapter, not routing through a cloud that also sells it.
- Which vendor served a call is still the provider's own claim: vendor request IDs cannot be checked publicly. Trust in vendor-backed calls rests on the provider's identity and reputation, not on the audit.
