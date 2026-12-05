# Build from this directory: docker build -t provider-gateway .

FROM golang:1.26.11-alpine@sha256:ecb67f987aa1a57794c91d19ade7ae0209f2f0f5496aaef9e6ae85ddf92d02ab AS build
WORKDIR /src
# Dependencies: the Hedera SDK for posting receipts, pgx and goose for the
# receipt database.
COPY go.mod go.sum ./
RUN go mod download
COPY . .
RUN CGO_ENABLED=0 go build -trimpath -ldflags="-s -w" -o /out/provider-gateway . \
 && mkdir /out/receipts

# Static base with CA certificates for the facilitator, the Mirror Node and an
# https upstream; runs as uid 65532.
FROM gcr.io/distroless/static-debian13:nonroot@sha256:8ce6dd87e9823c5b48dcfb2c8604714ccb351ce59607327bcc4957448da279b5
COPY --from=build /out/provider-gateway /provider-gateway
# Listen on all interfaces inside the container. The gateway is meant to be
# public; put a TLS proxy in front of it rather than publishing plain HTTP.
ENV PROVIDER_GATEWAY_ADDR=0.0.0.0:8083
# The image holds no prices. Mount the provider's price file here, read-only
# and readable by uid 65532: -v "$PWD/prices.json:/etc/provider-gateway/prices.json:ro"
ENV PROVIDER_GATEWAY_PRICES_FILE=/etc/provider-gateway/prices.json
# Receipts wait in PostgreSQL (PROVIDER_GATEWAY_DB_URL). Receipt files an older
# gateway left in this folder are imported once at start; mount its old volume
# here for one release.
COPY --from=build --chown=65532:65532 /out/receipts /var/lib/provider-gateway/receipts
ENV PROVIDER_GATEWAY_RECEIPTS_DIR=/var/lib/provider-gateway/receipts
VOLUME /var/lib/provider-gateway/receipts
EXPOSE 8083
# The image has no shell or curl; the binary asks its own /healthz.
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 CMD ["/provider-gateway", "healthcheck"]
ENTRYPOINT ["/provider-gateway"]
