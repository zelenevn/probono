# Build from this directory: docker build -t vendor-adapter .

FROM golang:1.26.11-alpine@sha256:ecb67f987aa1a57794c91d19ade7ae0209f2f0f5496aaef9e6ae85ddf92d02ab AS build
# The SDKs are large: on a builder with 2 GB of memory, pass
# --build-arg GOFLAGS=-p=1 so the compiler is not killed.
ARG GOFLAGS
WORKDIR /src
COPY go.mod go.sum ./
RUN go mod download
COPY . .
RUN CGO_ENABLED=0 go build -trimpath -ldflags="-s -w" -o /out/vendor-adapter .

# Static base with CA certificates for the vendor APIs; runs as uid 65532.
FROM gcr.io/distroless/static-debian13:nonroot@sha256:8ce6dd87e9823c5b48dcfb2c8604714ccb351ce59607327bcc4957448da279b5
COPY --from=build /out/vendor-adapter /vendor-adapter
# Listen on all interfaces inside the container. Keep it private by how the
# port is published (127.0.0.1 or an internal network), not by this address.
ENV VENDOR_ADAPTER_ADDR=0.0.0.0:8085
EXPOSE 8085
ENTRYPOINT ["/vendor-adapter"]
