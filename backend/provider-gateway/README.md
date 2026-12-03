# Provider gateway

What a provider installs in front of its own model to sell inference on the market, one paid HTTP request at a time. **Not built yet:** the task is T06c.

- OpenAI-compatible endpoint (`POST /v1/chat/completions`) behind x402.
- Unpaid request: returns 402 with the amount, the asset, its `payTo` account and the facilitator's fee payer.
- Paid request: the facilitator verifies the payment, the upstream runs the model, then the facilitator settles. The answer is returned only after the Mirror Node shows the payment as successful.
- The upstream is any OpenAI-compatible server on the provider's side: a model server, a third-party API, or [`simple-adapter`](../simple-adapter). The gateway maps each model name it sells to one upstream.
- Fixed price per request by output-size tier.
- Later: a `usage.receipt` for each paid call (T07) and a manifest.

Host it publicly early and announce it to other teams (Most Profitable Agent needs outside revenue).

Decisions: [x402 payer and wire format](../../docs/decisions/0001-x402-payer.md), [provider gateway and upstreams](../../docs/decisions/0003-provider-gateway-and-upstreams.md).
