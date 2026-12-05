# Build from the repository root, which holds @probono/shared and @probono/tools:
#   docker build -f backend/web-runner/Dockerfile -t web-runner .

FROM node:24.23.0-alpine@sha256:c20202e30389495313c0525dea9595a486ff2b09dda6bdf40bf95706e2498a54 AS build
WORKDIR /app
COPY packages/shared/package.json packages/shared/package-lock.json packages/shared/
RUN cd packages/shared && npm ci --ignore-scripts
COPY packages/shared packages/shared
RUN cd packages/shared && npm run build
COPY agents/tools/package.json agents/tools/package-lock.json agents/tools/
RUN cd agents/tools && npm ci --omit=dev --ignore-scripts
COPY agents/tools/src agents/tools/src
COPY backend/web-runner/package.json backend/web-runner/package-lock.json backend/web-runner/
RUN cd backend/web-runner && npm ci --omit=dev --ignore-scripts
COPY backend/web-runner/src backend/web-runner/src
COPY backend/web-runner/migrations backend/web-runner/migrations

FROM node:24.23.0-alpine@sha256:c20202e30389495313c0525dea9595a486ff2b09dda6bdf40bf95706e2498a54
ENV NODE_ENV=production
COPY --from=build /app /app
RUN mkdir -p /var/lib/web-runner/records && chown -R node:node /var/lib/web-runner && chmod -R 700 /var/lib/web-runner
WORKDIR /app/backend/web-runner
USER node
ENV WEB_RUNNER_URL=http://0.0.0.0:8088
ENV WEB_RUNNER_RECORDS_DIR=/var/lib/web-runner/records
VOLUME /var/lib/web-runner/records
EXPOSE 8088
HEALTHCHECK --interval=10s --timeout=5s --start-period=30s --retries=3 CMD ["node", "-e", "fetch('http://127.0.0.1:8088/healthz').then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))"]
CMD ["node", "src/main.ts"]
