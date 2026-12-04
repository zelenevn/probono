# Build from this directory: docker build -t indexer .

FROM golang:1.26.11-alpine@sha256:ecb67f987aa1a57794c91d19ade7ae0209f2f0f5496aaef9e6ae85ddf92d02ab AS build
WORKDIR /src
# The only dependency is pgx, the Postgres driver.
COPY go.mod go.sum ./
RUN go mod download
COPY . .
RUN CGO_ENABLED=0 go build -trimpath -ldflags="-s -w" -o /out/indexer .

# Static base with CA certificates for the Mirror Node; runs as uid 65532.
FROM gcr.io/distroless/static-debian13:nonroot@sha256:8ce6dd87e9823c5b48dcfb2c8604714ccb351ce59607327bcc4957448da279b5
COPY --from=build /out/indexer /indexer
# Listen on all interfaces inside the container. Put a TLS proxy in front of
# it rather than publishing plain HTTP.
ENV INDEXER_ADDR=0.0.0.0:8084
EXPOSE 8084
# The image has no shell or curl; the binary asks its own /healthz.
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 CMD ["/indexer", "healthcheck"]
ENTRYPOINT ["/indexer"]
