# Lab agent MCP server. Node runs the TypeScript sources directly (type stripping).
#
#   docker build -t probono-agent-mcp:<commit> .
FROM node:24.22.3-alpine@sha256:116b800c3754b440ee0aa3ed2f20f5bf3d99a554bfd9adeea09ea8017f6e85f5

WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund
COPY src ./src

USER node
ENV NODE_ENV=production
ENV AGENT_MCP_HOST=0.0.0.0
ENV AGENT_MCP_PORT=8090
EXPOSE 8090
CMD ["node", "src/server.ts"]
