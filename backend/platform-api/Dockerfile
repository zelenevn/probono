FROM node:24.23.0-alpine@sha256:c20202e30389495313c0525dea9595a486ff2b09dda6bdf40bf95706e2498a54 AS build
WORKDIR /app
COPY packages/shared/package.json packages/shared/package-lock.json packages/shared/
RUN cd packages/shared && npm ci --ignore-scripts
COPY packages/shared packages/shared
RUN cd packages/shared && npm run build
COPY agents/tools/package.json agents/tools/package-lock.json agents/tools/
RUN cd agents/tools && npm ci --omit=dev --ignore-scripts
COPY agents/tools/src agents/tools/src
COPY backend/platform-api/package.json backend/platform-api/package-lock.json backend/platform-api/
RUN cd backend/platform-api && npm ci --omit=dev --ignore-scripts
COPY backend/platform-api/src backend/platform-api/src
COPY backend/platform-api/scripts backend/platform-api/scripts

FROM node:24.23.0-alpine@sha256:c20202e30389495313c0525dea9595a486ff2b09dda6bdf40bf95706e2498a54
ENV NODE_ENV=production
COPY --from=build /app /app
RUN mkdir -p /var/lib/platform-api && chown node:node /var/lib/platform-api
WORKDIR /app/backend/platform-api
USER node
ENV PLATFORM_API_URL=http://0.0.0.0:8087
ENV PLATFORM_STATE_DIR=/var/lib/platform-api
VOLUME /var/lib/platform-api
EXPOSE 8087
HEALTHCHECK --interval=10s --timeout=5s --start-period=30s --retries=3 CMD ["node", "-e", "fetch('http://127.0.0.1:8087/healthz').then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))"]
CMD ["node", "src/main.ts"]
