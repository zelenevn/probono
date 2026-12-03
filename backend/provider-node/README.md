# Provider node

Sells inference from an open model, one paid HTTP request at a time.

- OpenAI-compatible endpoint behind x402 middleware.
- Unpaid request returns 402 with amount, token, `payTo` and the facilitator's fee payer.
- Paid request: facilitator verifies, model runs, then settle and post `usage.receipt`.
- Fixed price per request by output-size tier. Fixed seed per call.
- Publishes a manifest: model, weights hash, precision, serving-stack version.

Host it publicly early and announce it to other teams (Most Profitable Agent needs outside revenue).
