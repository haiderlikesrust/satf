# syntax=docker/dockerfile:1
# One small Node server: the site, the API and the wallet engine. Dokploy runs it as a Swarm service and
# updates it start-first, so the new version takes over before the old one stops (docs/DOKPLOY.md).
FROM node:24-bookworm-slim AS dependencies
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund

FROM node:24-bookworm-slim AS app
WORKDIR /app
# TRUST_PROXY: Traefik sits in front, so visitor IPs come from X-Forwarded-For.
# DATA_DIR: the database lives here. Mount a Dokploy volume on it or every update starts from nothing.
ENV NODE_ENV=production PORT=3000 TRUST_PROXY=1 DATA_DIR=/app/data NODE_NO_WARNINGS=1
COPY --from=dependencies --chown=node:node /app/node_modules ./node_modules
COPY --chown=node:node package.json server.js ./
COPY --chown=node:node lib ./lib
COPY --chown=node:node public ./public
# So `npm test` can be run from the container's terminal. It uses a throwaway database and a fake network.
COPY --chown=node:node test ./test
RUN mkdir -p data && chown node:node data
USER node
EXPOSE 3000
# Healthy includes "standby": during an update the new server waits for the old one to hand over.
HEALTHCHECK --interval=5s --timeout=3s --start-period=20s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:3000/api/health').then(r => process.exit(r.ok ? 0 : 1), () => process.exit(1))"]
# node is PID 1, so it receives SIGTERM itself and can hand over cleanly.
CMD ["node", "server.js"]
