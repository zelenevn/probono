# Simple adapter

An optional upstream for a [provider gateway](../provider-gateway) that serves vendor models (Anthropic, OpenAI). **Demo only.**

A provider gateway takes the payment and forwards the request to an upstream, which is any OpenAI-compatible server the provider runs or rents. This adapter is one such upstream: it calls the vendors' own APIs and keeps their keys out of the public-facing gateway. A provider can use a model server or a third-party API such as OpenRouter instead. See [provider gateway and upstreams](../../docs/decisions/0003-provider-gateway-and-upstreams.md).

- The provider gateway takes the x402 payment, then calls the adapter as its upstream. The adapter has no payment logic, prices or receipts.
- Holds the vendor API keys; the provider gateway and labs never see them.
- Token counts come from the vendor's API response.
- Vendor models are not reproducible: no weights hash, no seed. A provider that serves them is listed as unaudited.
- Production needs written vendor approval (resale terms). See the architecture doc.

Vendors: Anthropic (Messages API) and OpenAI (Chat Completions). A client is built only for the vendors the allow-list uses.

The adapter calls each model only through its maker's own API, never through a reseller or cloud such as Bedrock, Vertex or Azure OpenAI. Inside the adapter, model and vendor are one to one, so the model name identifies the vendor. See [the decision record](../../docs/decisions/0002-simple-adapter-internal-upstream.md).

## API

`POST /v1/chat/completions` with `Authorization: Bearer $SIMPLE_ADAPTER_SECRET`.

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

- Accepted fields: `model`, `messages`, `max_tokens`, `seed`, `temperature`, `stream` (must be false), and the canonical inference request's own `maxTokens` and `template` (must be `chatml`). Anything else is a 400.
- A token limit is required, as `max_tokens` or `maxTokens`. The agent tools and the web runner send the canonical request as is, and the provider gateway adds `max_tokens` with its tier's limit when a body has none, so a canonical call arrives with both: the smaller one is used, so a call never generates more than the caller asked for. `template` has no effect on the vendor call.
- Roles: `system` (only before the others), `user`, `assistant`. Content is a non-empty string. The last message is from the user. OpenAI receives the system prompt as a `developer` message.
- `seed` and `temperature` are accepted and never cause an error. Anthropic gets neither: the API has no seed and current models reject temperature. OpenAI gets `seed` (best effort, no guarantee) but not `temperature`, whose support differs between reasoning models.
- The response is an OpenAI `chat.completion`. `model` is the model the vendor ran. `usage` has `prompt_tokens`, `completion_tokens` (reasoning included) and `completion_tokens_details.reasoning_tokens`. `finish_reason` is `stop`, `length` or `content_filter` (the model refused).

Errors are `{"error": {"message", "code"}}`:

| Status | Code | When |
| --- | --- | --- |
| 400 | `invalid_request` | Bad JSON, unknown field, model not in the allow-list, `max_tokens` out of range |
| 401 | `unauthorized` | Missing or wrong secret; the vendor is not called |
| 413 | `invalid_request` | Body over `SIMPLE_ADAPTER_MAX_BODY_BYTES` |
| 400 | `upstream_rejected` | The vendor rejected the request |
| 429 | `upstream_rate_limited` | The vendor is rate limiting |
| 502 | `upstream_unavailable` | Vendor down, bad key, unknown vendor model, OpenAI credit or spend limit reached |
| 504 | `upstream_timeout` | No answer within `SIMPLE_ADAPTER_TIMEOUT` |

The vendor's own error is logged, never returned.

`GET /v1/models` with the same secret lists the names a caller may send as `model`, so the provider gateway can learn them:

```json
{"object": "list", "data": [
  {"id": "claude-opus-5-5", "object": "model", "created": 0, "owned_by": "anthropic"},
  {"id": "gpt", "object": "model", "created": 0, "owned_by": "openai"}
]}
```

- One entry per name in `SIMPLE_ADAPTER_MODELS`, sorted by `id`. An alias is listed under its name, without the vendor model behind it.
- `owned_by` is the vendor. `created` is always 0: the adapter does not know a model's release date.
- No vendor call. A missing or wrong secret gets the same 401 as chat completions.

`GET /healthz` answers `ok` without a secret.

## API docs

- `GET /openapi.json`: the OpenAPI 3.1 description, from [`internal/server/openapi.json`](./internal/server/openapi.json).
- `GET /docs`: Swagger UI for it. "Authorize" takes the adapter secret, and "Try it out" makes real, billed vendor calls.

Neither needs the secret. Swagger UI 5.35.0 loads from jsDelivr with integrity hashes, so the browser needs internet access. Tests check that the spec's paths, error codes and schema fields match the code; update `openapi.json` along with the request or response types.

## Config

| Variable | Default | Meaning |
| --- | --- | --- |
| `SIMPLE_ADAPTER_ADDR` | `127.0.0.1:8085` | Listen address. Keep it off the public host. |
| `SIMPLE_ADAPTER_SECRET` | required | Shared with the provider gateway, 32+ characters |
| `SIMPLE_ADAPTER_MODELS` | `anthropic:claude-opus-5-5` | Allow-list, comma-separated: `vendor:model` (requested by the model ID) or `name=vendor:model`. Vendors: `anthropic`, `openai`. |
| `ANTHROPIC_API_KEY` | required if an `anthropic` model is listed | Vendor key |
| `OPENAI_API_KEY` | required if an `openai` model is listed | Vendor key |
| `SIMPLE_ADAPTER_MAX_TOKENS` | `8192` | Highest `max_tokens` a caller may ask for (at most 21000 without streaming) |
| `SIMPLE_ADAPTER_MAX_BODY_BYTES` | `65536` | Request body cap; bounds the input the vendor bills |
| `SIMPLE_ADAPTER_ANTHROPIC_EFFORT` | `low` | Anthropic `output_config.effort`: `low`, `medium`, `high`, `xhigh`, `max` |
| `SIMPLE_ADAPTER_OPENAI_REASONING_EFFORT` | `low` | OpenAI `reasoning_effort`: `none` to `max`, or `omit` to leave it out for models that do not take it |
| `SIMPLE_ADAPTER_TIMEOUT` | `3m` | Deadline for one vendor call |

Reasoning tokens count against `max_tokens` with both vendors. Not every model takes every effort value; a value the model rejects makes every call fail with `upstream_rejected`.

Example with both vendors:

```sh
SIMPLE_ADAPTER_MODELS=anthropic:claude-opus-5-5,gpt=openai:gpt-5.6-terra
```

## Run and test

```sh
cd backend/simple-adapter
go test ./...
cp .env.example .env   # then fill in the secret and the keys
set -a; . ./.env; set +a
go run .
```

[`.env.example`](./.env.example) in this folder has only the adapter's settings; the root `.env.example` has them too, for running the whole stack.

Tests use fake vendors and never call the Anthropic or OpenAI API.

CI ([`.github/workflows/simple-adapter.yml`](../../.github/workflows/simple-adapter.yml)) runs on pull requests and pushes to `main` that touch this folder. It checks `gofmt` and `go mod tidy`, then runs `go vet` and `go test -race`.

## Docker

From this folder, with a filled-in `.env`:

```sh
make run     # rebuild the image, replace the container, wait for /healthz
make logs    # follow the logs
make stop    # remove the container
```

- `make run` publishes the adapter on `127.0.0.1:8085` (`PORT=...` to change it).
- It stops early if `.env` is missing, and prints the container's last log lines if the adapter exits at startup, for example on an empty secret.
- Docker context: if Colima's default profile (context `colima`) is running, `make` uses it, since the build needs its memory. Otherwise it uses the current context. `DOCKER_CONTEXT=...` overrides both.
- The build runs one compile job at a time (`BUILD_ARGS=--build-arg GOFLAGS=-p=1`). On a large builder, `BUILD_ARGS=` is faster.
- Docker's layer cache still applies; `BUILD_ARGS="--no-cache --build-arg GOFLAGS=-p=1"` forces a clean build.

The same by hand:

```sh
cd backend/simple-adapter
docker build -t simple-adapter .
docker run --rm -p 127.0.0.1:8085:8085 --env-file .env simple-adapter
```

- Inside the container the adapter must listen on `0.0.0.0:8085`, which the image sets; this folder's `.env.example` leaves `SIMPLE_ADAPTER_ADDR` unset for that reason. With the root `.env`, which sets `127.0.0.1:8085`, add `-e SIMPLE_ADAPTER_ADDR=0.0.0.0:8085` after `--env-file`; `-e` wins. Keep the adapter private through the published port: `127.0.0.1` or an internal network only.
- The image is distroless static (Debian 13, nonroot) with CA certificates, about 8 MB, and runs as uid 65532. Base images are pinned by digest.
- `.dockerignore` sends only the Go module and sources; `.env`, `*.pem`, `*.key` and `keys/` stay out even inside `internal/`.
- The compiler needs about 2.5 GB of memory for each vendor SDK, and compiles both at once by default. On a small builder add `--build-arg GOFLAGS=-p=1` and give it at least 4 GB; a 2 GB Colima VM cannot build the image (`colima start --memory 4`).
- No `HEALTHCHECK`: the image has no shell or curl. Point the orchestrator's HTTP probe at `/healthz`.
