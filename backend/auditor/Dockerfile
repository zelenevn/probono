# Build from the repository root, because the auditor imports packages/shared:
#   docker build -f backend/auditor/Dockerfile -t auditor .
# Dockerfile.dockerignore next to this file keeps the context to the two Go
# modules.

FROM golang:1.26.11-alpine@sha256:ecb67f987aa1a57794c91d19ade7ae0209f2f0f5496aaef9e6ae85ddf92d02ab AS build
WORKDIR /src
# The module files first, so the downloads are cached: the Hedera SDK for
# posting, and the shared package's JSON Schema library.
COPY packages/shared/go.mod packages/shared/go.sum packages/shared/
COPY backend/auditor/go.mod backend/auditor/go.sum backend/auditor/
RUN cd backend/auditor && go mod download
COPY packages/shared packages/shared
COPY backend/auditor backend/auditor
RUN cd backend/auditor \
 && CGO_ENABLED=0 go build -trimpath -ldflags="-s -w" -o /out/auditor . \
 && mkdir /out/data

# Static base with CA certificates for the Mirror Node, the consensus nodes
# and an https indexer or reference server; runs as uid 65532.
FROM gcr.io/distroless/static-debian13:nonroot@sha256:8ce6dd87e9823c5b48dcfb2c8604714ccb351ce59607327bcc4957448da279b5
COPY --from=build /out/auditor /auditor
# Listen on all interfaces inside the container. Put a TLS proxy in front of
# it rather than publishing plain HTTP.
ENV AUDITOR_ADDR=0.0.0.0:8082
# The image holds no registry. Mount it here, read-only and readable by uid
# 65532: -v "$PWD/registry.json:/etc/auditor/registry.json:ro"
ENV AUDITOR_REGISTRY_FILE=/etc/auditor/registry.json
# Audits and the outbox. Mount a volume: what is in it when the container
# goes must be there when the next one starts.
COPY --from=build --chown=65532:65532 /out/data /var/lib/auditor
ENV AUDITOR_DATA_DIR=/var/lib/auditor
VOLUME /var/lib/auditor
EXPOSE 8082
# The image has no shell or curl; the binary asks its own /healthz.
HEALTHCHECK --interval=30s --timeout=5s --start-period=30s --retries=3 CMD ["/auditor", "healthcheck"]
ENTRYPOINT ["/auditor"]
