# Vendor gateway

An internal upstream that serves vendor models to the provider node. **Demo only.**

- The provider node takes the x402 payment, then calls the gateway as its model upstream (`MODEL_UPSTREAM_URL`). The gateway has no payment logic, prices or receipts.
- Holds the vendor API keys; the provider node and labs never see them.
- Token counts come from the vendor's API response.
- Vendor models are not reproducible: no weights hash, no seed. The auditor must skip calls served through the gateway.
- Production needs written vendor approval (resale terms). See the architecture doc.

Vendors: Anthropic. OpenAI is a follow-up.

## API

`POST /v1/chat/completions` with `Authorization: Bearer $VENDOR_GATEWAY_SECRET`.

```json
{
  "model": "claude-opus-5-5",
  "max_tokens": 1024,
  "seed": 42,
  "temperature": 0,
  "messages": [
    {"role": "system", "content": "Be brief."},
    {"role": "user", "content": "Hello"}
  ]
}
```

- Accepted fields: `model`, `messages`, `max_tokens` (required), `seed`, `temperature`, `stream` (must be false). Anything else is a 400.
- Roles: `system` (only before the others), `user`, `assistant`. Content is a non-empty string. The last message is from the user.
- `seed` and `temperature` are accepted and not sent to Anthropic: the API has no seed and current models reject temperature.
- The response is an OpenAI `chat.completion`. `model` is the model the vendor ran. `usage` has `prompt_tokens`, `completion_tokens` (reasoning included) and `completion_tokens_details.reasoning_tokens`. `finish_reason` is `stop`, `length` or `content_filter` (the model refused).

Errors are `{"error": {"message", "code"}}`:

| Status | Code | When |
| --- | --- | --- |
| 400 | `invalid_request` | Bad JSON, unknown field, model not in the allow-list, `max_tokens` out of range |
| 401 | `unauthorized` | Missing or wrong secret; the vendor is not called |
| 413 | `invalid_request` | Body over `VENDOR_GATEWAY_MAX_BODY_BYTES` |
| 400 | `upstream_rejected` | The vendor rejected the request |
| 429 | `upstream_rate_limited` | The vendor is rate limiting |
| 502 | `upstream_unavailable` | Vendor down, bad key, unknown vendor model |
| 504 | `upstream_timeout` | No answer within `VENDOR_GATEWAY_TIMEOUT` |

The vendor's own error is logged, never returned.

`GET /healthz` answers `ok` without a secret.

## Config

| Variable | Default | Meaning |
| --- | --- | --- |
| `VENDOR_GATEWAY_ADDR` | `127.0.0.1:8085` | Listen address. Keep it off the public host. |
| `VENDOR_GATEWAY_SECRET` | required | Shared with the provider node, 32+ characters |
| `ANTHROPIC_API_KEY` | required | Vendor key |
| `VENDOR_GATEWAY_MODELS` | `claude-opus-5-5` | Allow-list: `name` or `name=vendor-model`, comma-separated |
| `VENDOR_GATEWAY_MAX_TOKENS` | `8192` | Highest `max_tokens` a caller may ask for (at most 21000 without streaming) |
| `VENDOR_GATEWAY_MAX_BODY_BYTES` | `65536` | Request body cap; bounds the input the vendor bills |
| `VENDOR_GATEWAY_EFFORT` | `low` | Anthropic effort: `low` to `max`. Reasoning tokens count against `max_tokens`. |
| `VENDOR_GATEWAY_TIMEOUT` | `3m` | Deadline for one vendor call |

## Run and test

```sh
cd backend/vendor-gateway
go test ./...
VENDOR_GATEWAY_SECRET=$(openssl rand -hex 32) ANTHROPIC_API_KEY=sk-ant-... go run .
```

Tests use fake vendors and never call the Anthropic API.
