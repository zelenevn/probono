# Vendor gateway is an internal upstream, not a provider node

**Date:** 2026-12-03

## Decision

- The vendor gateway is a model upstream behind the provider node, not a separate provider. The provider node takes the x402 payment, posts the receipt and picks the upstream; for now the gateway is its only upstream.
- The gateway has no payment logic, prices, receipts, manifest or Hedera account. It forwards an OpenAI-compatible request to the vendor and returns the completion with the vendor's token counts.
- It answers only requests that carry a shared secret from the provider node and does not listen on the public host.
- It is tracked as its own task, T06b, in M1, ahead of the build order's "only if time allows".
- Vendors: Anthropic (default model `claude-opus-5-5`, effort `low`) and OpenAI through Chat Completions. The allow-list names the vendor of each model.
- The gateway calls each model only through its maker's own API: Claude through the Anthropic API, GPT through the OpenAI API. No resellers or clouds (Amazon Bedrock, Google Vertex, Azure OpenAI and the like). Model and vendor are one to one, so the model name identifies the vendor, and requests and responses carry no separate vendor field.

## Why

- One payment per call: if the gateway charged too, a lab would pay twice.
- Vendor keys stay in one process that nothing public can reach. Without the secret, anyone who found the gateway would get the models for free on our key.
- The provider node needs a working upstream for the M1 demo.
- The same model sold through several vendors can differ in version, price, region, data terms and safety settings, and a caller could not tell which vendor served a call. Going only to the maker removes that ambiguity.

## Consequences

- Vendor models are not reproducible: no weights hash; Anthropic has no seed and current Claude models reject `temperature`; OpenAI's seed is best effort only. While the gateway is the only upstream, T06's "same seed returns the same text" check cannot pass.
- The provider node must mark vendor-served calls in its manifest and receipts, and the auditor must skip them; otherwise every audit fails and the node is delisted.
- The provider node needs the gateway secret in its config.
- Adding a model from another maker means adding that maker's adapter, not routing through a cloud that also sells it.
- Which vendor served a call is still the provider's own claim: vendor request IDs cannot be checked publicly. Trust in vendor-backed calls rests on the provider's identity and reputation, not on the audit.
