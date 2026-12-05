# Build from the repository root, because the auditor imports packages/shared:
#   docker build -f backend/auditor/Dockerfile -t auditor .
# Dockerfile.dockerignore next to this file keeps the context to the two Go
# modules.
#
# One image, two binaries: /auditor (the default) and /auditor-worker.
#   docker run ... auditor
#   docker run ... --entrypoint /auditor-worker auditor

FROM golang:1.26.11-alpine@sha256:ecb67f987aa1a57794c91d19ade7ae0209f2f0f5496aaef9e6ae85ddf92d02ab AS build
WORKDIR /src
# The module files first, so the downloads are cached: the Hedera SDK for
# posting, pgx and goose for Postgres, and the shared package's JSON Schema
# library.
COPY packages/shared/go.mod packages/shared/go.sum packages/shared/
COPY backend/auditor/go.mod backend/auditor/go.sum backend/auditor/
RUN cd backend/auditor && go mod download
COPY packages/shared packages/shared
COPY backend/auditor backend/auditor
RUN cd backend/auditor \
 && CGO_ENABLED=0 go build -trimpath -ldflags="-s -w" -o /out/ ./cmd/auditor ./cmd/auditor-worker

# Static base with CA certificates for the Mirror Node, the consensus nodes
# and an https indexer or reference server; runs as uid 65532.
FROM gcr.io/distroless/static-debian13:nonroot@sha256:8ce6dd87e9823c5b48dcfb2c8604714ccb351ce59607327bcc4957448da279b5
COPY --from=build /out/auditor /auditor
COPY --from=build /out/auditor-worker /auditor-worker
# Listen on all interfaces inside the container. Put a TLS proxy in front of
# the auditor rather than publishing plain HTTP. The worker's address only
# serves its /healthz.
ENV AUDITOR_ADDR=0.0.0.0:8082
ENV AUDITOR_WORKER_ADDR=0.0.0.0:8086
# The image holds no registry and no models file. Mount them here, read-only
# and readable by uid 65532:
#   -v "$PWD/registry.json:/etc/auditor/registry.json:ro"            (auditor)
#   -v "$PWD/worker-models.json:/etc/auditor/worker-models.json:ro"  (worker)
ENV AUDITOR_REGISTRY_FILE=/etc/auditor/registry.json
ENV AUDITOR_WORKER_MODELS_FILE=/etc/auditor/worker-models.json
EXPOSE 8082
# The image has no shell or curl; each binary asks its own /healthz. This is
# the auditor's check, for the default entrypoint; a container that runs the
# worker must replace it with ["/auditor-worker", "healthcheck"], as
# docker-compose.yml does. The start reads the whole receipt log first.
HEALTHCHECK --interval=30s --timeout=5s --start-period=60s --retries=3 CMD ["/auditor", "healthcheck"]
ENTRYPOINT ["/auditor"]
