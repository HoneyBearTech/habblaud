# syntax=docker/dockerfile:1
#
# Habblaud in a container: virtual office of the Claude Code agents.
#
# Use `npm run docker:up` (scripts/docker-up.ts): it detects the Claude Code accounts on the host,
# generates docker-compose.override.yml with the READ-ONLY mounts of <account>/projects,
# <account>/sessions and ~/.habblaud/usage and starts the service. This Dockerfile alone mounts nothing from the host.

# ---------------------------------------------------------------------------------------------
# Stage 1: builds the client (Vite) and bundles the server (esbuild) into dist/.
# ---------------------------------------------------------------------------------------------
# The base image is pinned by digest (the same in both stages), so the build is reproducible; Renovate
# (renovate.json) changes the tag and the digest together when a new version comes out.
FROM node:26-alpine@sha256:454d0b047f8c94058fee4e5c4c05c6ff84eb61989321c334cbb6f343f295a9eb AS builder
WORKDIR /app

# Dependencies first: the layer stays cached as long as the lockfile doesn't change.
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund

COPY . .
RUN npm run build

# ---------------------------------------------------------------------------------------------
# Stage 2: lean runtime. The server has no runtime dependencies (only node:* modules),
# so dist/ and package.json (name, version and "type": "module") are enough.
# ---------------------------------------------------------------------------------------------
FROM node:26-alpine@sha256:454d0b047f8c94058fee4e5c4c05c6ff84eb61989321c334cbb6f343f295a9eb AS runtime

# HABBLAUD_USAGE_DIR: where docker-up mounts (read-only) the usage captured by the statusline tap and the Antigravity
# usage helper (antigravity-usage.json, written on the host by npm run antigravity-usage:install).
ENV NODE_ENV=production \
    HABBLAUD_HOST=0.0.0.0 \
    HABBLAUD_PORT=4747 \
    HABBLAUD_IN_DOCKER=1 \
    HABBLAUD_DATA_DIR=/data \
    HABBLAUD_USAGE_DIR=/usage

WORKDIR /app

COPY --from=builder /app/package.json ./package.json
COPY --from=builder /app/dist ./dist

# Habblaud state (persisted names). The named volume inherits this owner on the first mount.
RUN mkdir -p /data && chown node:node /data

# Unprivileged user (already exists in the official Node image). The code stays owned by root,
# so the process can't change it; only /data is writable.
USER node

EXPOSE 4747
VOLUME ["/data"]

HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:4747/api/health',{signal:AbortSignal.timeout(4000)}).then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"]

CMD ["node", "dist/server/index.js"]
