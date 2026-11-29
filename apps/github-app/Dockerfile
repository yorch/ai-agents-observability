# syntax=docker/dockerfile:1.24

# ── Base ──────────────────────────────────────────────────────────────────────
FROM oven/bun:1.3.14-alpine AS base
WORKDIR /app
# keytar (transitive native dep via packages/auth) compiles via node-gyp during
# `bun install`; provide its build toolchain. This lives in the build-only stages
# (deps/build) and never reaches the production stage. keytar is loaded lazily with
# a try/catch fallback, so the runtime image needs no libsecret.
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
# dependency builds — notably keytar via node-gyp — working.
COPY packages/db/prisma.config.ts packages/db/
COPY packages/db/prisma packages/db/prisma
RUN bun install --frozen-lockfile

# ── Build ─────────────────────────────────────────────────────────────────────
FROM deps AS build
COPY packages/ packages/
COPY apps/github-app/ apps/github-app/
COPY tsconfig.base.json ./
# Generate Prisma client before bundling
RUN cd packages/db && bunx prisma generate
# NODE_ENV=production at build time so bun build inlines the correct value
# for process.env.NODE_ENV (Bun replaces it statically). Without this, the
# bundle hardcodes "development" and pino tries to load pino-pretty at runtime.
RUN NODE_ENV=production bun build apps/github-app/src/index.ts \
      --target bun \
      --outdir apps/github-app/dist \
      --external '@prisma/client'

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

RUN addgroup -S github-app && adduser -S github-app -G github-app
USER github-app

COPY --from=build --chown=github-app:github-app /app/apps/github-app/dist ./dist
COPY --from=build --chown=github-app:github-app /app/packages/db/src/generated ./packages/db/src/generated
COPY --from=deps --chown=github-app:github-app /app/node_modules/@prisma/client ./node_modules/@prisma/client
COPY --from=deps --chown=github-app:github-app /app/node_modules/@prisma/client-runtime-utils ./node_modules/@prisma/client-runtime-utils

ENV NODE_ENV=production
EXPOSE 4001

HEALTHCHECK --interval=30s --timeout=3s --start-period=10s --retries=3 \
  CMD ["bun", "-e", "fetch('http://127.0.0.1:4001/health').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"]

CMD ["bun", "run", "dist/index.js"]
