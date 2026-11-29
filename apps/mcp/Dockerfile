# syntax=docker/dockerfile:1.24

# ── Base ──────────────────────────────────────────────────────────────────────
FROM oven/bun:1.3.14-alpine AS base
WORKDIR /app
# Workspace install may build native deps (keytar via packages/auth). Build tools
# live in the build-only stages and never reach the production stage.
RUN apk add --no-cache build-base python3 libsecret-dev

# ── Dependencies ──────────────────────────────────────────────────────────────
FROM base AS deps
COPY bun.lock package.json bunfig.toml ./
COPY apps/github-app/package.json apps/github-app/
COPY apps/hook/package.json apps/hook/
COPY apps/ingest/package.json apps/ingest/
COPY apps/mcp/package.json apps/mcp/
COPY apps/site/package.json apps/site/
COPY apps/web/package.json apps/web/
COPY packages/access/package.json packages/access/
COPY packages/actions/package.json packages/actions/
COPY packages/auth/package.json packages/auth/
COPY packages/db/package.json packages/db/
COPY packages/github/package.json packages/github/
COPY packages/oauth/package.json packages/oauth/
COPY packages/queries/package.json packages/queries/
COPY packages/redaction/package.json packages/redaction/
COPY packages/schemas/package.json packages/schemas/
# The root `postinstall` runs `prisma generate`, so the schema must be present
# before install. Copying it here (rather than skipping scripts) keeps native
# dependency builds working.
COPY packages/db/prisma.config.ts packages/db/
COPY packages/db/prisma packages/db/prisma
RUN bun install --frozen-lockfile

# ── Build ─────────────────────────────────────────────────────────────────────
FROM deps AS build
COPY packages/ packages/
COPY apps/mcp/ apps/mcp/
COPY tsconfig.base.json ./
# NODE_ENV=production at build time so bun build inlines the production value
# for process.env.NODE_ENV (pino would otherwise load pino-pretty at runtime).
# Two bundles side by side in dist/: the server and the operator kill switch
# (`bun dist/disable-client.js <client_id>`, docs/deploy/mcp.md).
RUN NODE_ENV=production bun build apps/mcp/src/index.ts \
      --target bun \
      --outdir apps/mcp/dist \
 && NODE_ENV=production bun build apps/mcp/scripts/disable-client.ts \
      --target bun \
      --outdir apps/mcp/dist

# ── Production ────────────────────────────────────────────────────────────────
FROM oven/bun:1.3.14-alpine AS production
WORKDIR /app

ARG APP_VERSION=dev
ARG COMMIT_HASH=unknown
ARG BUILD_TIME=unknown
ARG GIT_BRANCH=unknown
ARG GIT_TAG=
ARG GIT_TIMESTAMP=unknown
ARG BUILD_NUMBER=0
ENV APP_VERSION=${APP_VERSION} \
    COMMIT_HASH=${COMMIT_HASH} \
    BUILD_TIME=${BUILD_TIME} \
    GIT_BRANCH=${GIT_BRANCH} \
    GIT_TAG=${GIT_TAG} \
    GIT_TIMESTAMP=${GIT_TIMESTAMP} \
    BUILD_NUMBER=${BUILD_NUMBER}

RUN addgroup -S mcp && adduser -S mcp -G mcp
USER mcp

# The bundles are self-contained (workspace packages and npm deps are inlined by
# bun build), so no node_modules are copied into this stage. dist/ holds index.js
# (the server) and disable-client.js (the kill-switch CLI).
COPY --from=build --chown=mcp:mcp /app/apps/mcp/dist ./dist

ENV NODE_ENV=production
EXPOSE 5000

HEALTHCHECK --interval=30s --timeout=3s --start-period=10s --retries=3 \
  CMD ["bun", "-e", "fetch('http://127.0.0.1:5000/health').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"]

CMD ["bun", "run", "dist/index.js"]
