# Build from the repository root, which holds @probono/shared:
#   docker build -f backend/policy-signer/Dockerfile -t policy-signer .

FROM node:24.23.0-alpine@sha256:c20202e30389495313c0525dea9595a486ff2b09dda6bdf40bf95706e2498a54 AS build
WORKDIR /app
COPY packages/shared/package.json packages/shared/package-lock.json packages/shared/
RUN cd packages/shared && npm ci --ignore-scripts
COPY packages/shared packages/shared
RUN cd packages/shared && npm run build
COPY backend/policy-signer/package.json backend/policy-signer/package-lock.json backend/policy-signer/
RUN cd backend/policy-signer && npm ci --omit=dev --ignore-scripts
COPY backend/policy-signer/src backend/policy-signer/src
COPY backend/policy-signer/scripts backend/policy-signer/scripts
COPY backend/policy-signer/migrations backend/policy-signer/migrations

FROM node:24.23.0-alpine@sha256:c20202e30389495313c0525dea9595a486ff2b09dda6bdf40bf95706e2498a54
ENV NODE_ENV=production
COPY --from=build /app /app
RUN mkdir -p /var/lib/policy-signer && chown node:node /var/lib/policy-signer
WORKDIR /app/backend/policy-signer
USER node
ENV POLICY_SIGNER_URL=http://0.0.0.0:8081
ENV GRANT_REGISTRY_PATH=/var/lib/policy-signer/grants.json
VOLUME /var/lib/policy-signer
EXPOSE 8081
HEALTHCHECK --interval=10s --timeout=5s --start-period=60s --retries=3 CMD ["node", "-e", "fetch('http://127.0.0.1:8081/healthz').then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))"]
CMD ["node", "src/main.ts"]
