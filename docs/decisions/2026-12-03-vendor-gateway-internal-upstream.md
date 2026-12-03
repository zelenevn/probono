# Vendor gateway is an internal upstream, not a provider node

**Date:** 2026-12-03

## Decision

- The vendor gateway is a model upstream behind the provider node, not a separate provider. The provider node takes the x402 payment, posts the receipt and picks the upstream; for now the gateway is its only upstream.
- The gateway has no payment logic, prices, receipts, manifest or Hedera account. It forwards an OpenAI-compatible request to the vendor and returns the completion with the vendor's token counts.
- It answers only requests that carry a shared secret from the provider node and does not listen on the public host.
- It is tracked as its own task, T06b, in M1, ahead of the build order's "only if time allows".
- Vendors: Anthropic (default model `claude-opus-5-5`, effort `low`) and OpenAI through Chat Completions. The allow-list names the vendor of each model.

## Why

- One payment per call: if the gateway charged too, a lab would pay twice.
- Vendor keys stay in one process that nothing public can reach. Without the secret, anyone who found the gateway would get the models for free on our key.
- The provider node needs a working upstream for the M1 demo.

## Consequences

- Vendor models are not reproducible: no weights hash; Anthropic has no seed and current Claude models reject `temperature`; OpenAI's seed is best effort only. While the gateway is the only upstream, T06's "same seed returns the same text" check cannot pass.
- The provider node must mark vendor-served calls in its manifest and receipts, and the auditor must skip them; otherwise every audit fails and the node is delisted.
- The provider node needs the gateway secret in its config.
