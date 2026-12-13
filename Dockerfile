# Logistics platform — production image (Phase C preparation).
# Zero npm dependencies, so no install step: copy only runtime files.
FROM node:24-alpine

ENV NODE_ENV=production \
    PORT=3000 \
    DATABASE_PATH=/data/logistics.db \
    TRUST_PROXY=1 \
    ENABLE_HSTS=1

WORKDIR /app

# Runtime files only: API, domain package, dashboard assets, scripts.
COPY package.json ./
COPY apps/api/src ./apps/api/src
COPY apps/web/public ./apps/web/public
COPY packages/domain/src ./packages/domain/src
COPY scripts ./scripts

# Persistent state lives on volumes, never in the image layer.
RUN mkdir -p /data /backups && chown -R node:node /app /data /backups
VOLUME ["/data", "/backups"]

USER node
EXPOSE 3000

# Liveness only (/health does no DB work). Readiness is /ready,
# checked by the reverse proxy / orchestrator, not Docker restart.
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD wget -q -O /dev/null http://127.0.0.1:3000/health || exit 1

# Node as PID 1 receives SIGTERM directly; server.ts drains
# in-flight requests and closes the DB before exiting 0.
CMD ["node", "apps/api/src/server.ts"]
