# Dockerfile — HIVV Company Private edition
#
# A company image ships the POSTURE, not just the binary: every privacy
# default is set HERE so a container that starts is already strict, and
# nothing has to remember a checklist. See public_html/companies/INSTALL.md.
#
# Build:  docker build -t hivv-company .
# Run:    docker run --rm -p 127.0.0.1:3011:3011 -v hivv-data:/data hivv-company
#
# The publish is to 127.0.0.1 ON PURPOSE: the port is never exposed to the
# LAN by default. Reaching it from another machine needs an explicit
# -p 0.0.0.0:3011:3011 AND a strong HIVV_ADMIN_TOKEN — the gateway refuses
# a non-loopback bind without one (private-mode assertSafeStartup), so the
# image fails closed rather than starting open.

FROM node:20-bookworm-slim

# The posture (HIVV_COMPANY_PRIVATE_TODO: the company config). These are the
# DEFAULTS of this image; an operator may override them, and overrides are
# visible in GET /api/privacy/status — never silently ignored.
ENV HIVV_EDITION=company \
    HIVV_PRIVACY_MODE=strict \
    HIVV_PRIVATE=1 \
    HIVV_MODE=local \
    HIVV_HIVE_JOIN=0 \
    HIVV_CLOUD_MODE=disabled \
    HIVV_TELEMETRY=disabled \
    HIVV_EXTERNAL_TOOLS=disabled \
    HIVV_DB_REQUIRED=0 \
    HIVV_DATA_DIR=/data \
    HIVV_BIND=0.0.0.0 \
    PORT=3011

WORKDIR /app

# Dependencies FIRST, as their own layer: the gateway has 17 runtime deps
# (express · pg · bcryptjs · the MCP SDK · …) — a clone is NOT dependency-
# free, and claiming otherwise is how an image ships and then dies on
# "Cannot find module 'express'". npm ci installs EXACTLY the lockfile, so
# two builds of the same commit produce the same tree.
COPY api/package.json api/package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force

# Then the source. .dockerignore keeps .git, node_modules and the worktrees
# out — the image needs source, not history.
COPY api ./api
COPY public_html ./public_html
COPY scripts ./scripts
COPY tests ./tests

# api/node_modules must resolve from /app/api — npm ci installed into
# /app/node_modules, so hoist the resolution the way node expects.
RUN ln -s /app/node_modules /app/api/node_modules 2>/dev/null || true

RUN mkdir -p /data && chown -R node:node /data /app
USER node

EXPOSE 3011

# Healthcheck hits the LOCAL loopback inside the container — a healthcheck
# that left the container would itself be egress.
HEALTHCHECK --interval=30s --timeout=5s --start-period=25s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:3011/api/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["node", "api/server.js"]
