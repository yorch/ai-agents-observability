# AI Coding Guidelines

This file provides guidance to AI Agents working **across the monorepo**. Per-app conventions live alongside the app:

| Directory | File | Covers |
|---|---|---|
| `apps/web/` | [`AGENTS.md`](apps/web/AGENTS.md) | tokens, UI primitives, chart grammar, routing (authoritative for the Next 16 SPA) |
| `apps/hook/` | [`AGENTS.md`](apps/hook/AGENTS.md) | adapter seam, the always-exit-0 rule, the perf budget, cross-compile |
| `apps/ingest/` | [`AGENTS.md`](apps/ingest/AGENTS.md) | routes, double redaction, cost recompute, the scheduled jobs |
| `apps/mcp/` | [`AGENTS.md`](apps/mcp/AGENTS.md) | MCP server and OAuth 2.1 AS: routes, token/scope tiers, the tool pipeline, adding a tool |
| `packages/db/` | [`AGENTS.md`](packages/db/AGENTS.md) | the two migration layers and the squashed-migration drift trap |
| `packages/{queries,access,actions,oauth}/` | each `AGENTS.md` | the shared read, decision, write and OAuth layers used by web and `apps/mcp` |

Those files **load only when an agent touches that directory**, so detail there is free; detail here is paid for in every session. This root file therefore covers cross-cutting concerns only. Put a new rule in the narrowest file it applies to, and add a per-directory `AGENTS.md` when a workspace's conventions genuinely differ.

> **Convention:** in every directory that has both, `AGENTS.md` is the real file and `CLAUDE.md` is a symlink to it. Edit `AGENTS.md`. Claude Code reads `CLAUDE.md`; other agents read `AGENTS.md`; the symlink means one file serves both.
>
> **Nested files add, they don't override.** Claude Code concatenates this file with the per-directory one. Other agents may load only the *nearest* file ([the AGENTS.md spec says "the closest one takes precedence"](https://agents.md/) and leaves merge behaviour unspecified), so each per-directory file restates the two or three invariants that would be dangerous to lose. Never write a rule in a nested file that *contradicts* this one — that resolves differently depending on which agent is reading.

> **Start here:** read [`DESIGN_DOC.md`](DESIGN_DOC.md) for the project's purpose (self-hosted observability for AI coding agents — Claude Code first, with adapters for opencode, Codex, Gemini CLI, Copilot CLI, Pi and omp), then [`PLAN.md`](PLAN.md) and [`tasks/INDEX.md`](tasks/INDEX.md) for current scope.

## Commands

This is a **bun + Turbo** monorepo. All commands run from the repo root.

```bash
# Build / lint / test / typecheck — Turbo fans out across workspaces
bun run build              # turbo run build
bun run typecheck          # turbo run typecheck
bun run test               # turbo run test
bun run test:e2e           # a few real-browser tests (not part of `test`); needs DATABASE_URL, see e2e/README.md
bun run check              # biome check + the source-encoding gate
bun run format             # biome format --write .
bun run clean              # remove build artifacts + tool caches; --dry-run to preview

# Per-app typecheck (faster during focused work)
bun run --cwd apps/web typecheck
bun run --cwd apps/ingest typecheck

# Per-app dev (run in separate terminals)
bun run --cwd apps/web dev          # Next.js 16 (Turbopack default)
bun run --cwd apps/ingest dev       # Hono server (telemetry ingestion)
bun run --cwd apps/github-app dev   # Hono server (GitHub webhooks)
bun run --cwd apps/mcp dev          # Hono server (MCP + OAuth 2.1 authorization server)
bun run --cwd apps/hook dev         # the developer-installed CLI; use during hook authoring

# Docker (Justfile is the preferred interface; run `just` to list all recipes)
just dev-infra-up                   # backing services for native app development
just dev-up                         # fully Dockerized development stack
just prod-check                     # validate the production env file + compose (prod-*-up runs it)
just prod-up                        # production with pre-built images
just prod-source-up                 # production built from source
bun run docker:infra:down:v         # DESTRUCTIVE — wipes the DB; no Just recipe by design

# Hook CLI — cross-compile single-binary artifacts for distribution
bun run --cwd apps/hook build:all   # darwin-arm64 + darwin-x64 + linux-arm64 + linux-x64
```

## Pre-commit gate (MANDATORY)

**Before every `git commit`, all four gates must pass.** Do not commit if any gate fails — fix the issue first.

```bash
bun run check        # Biome lint + format (zero warnings allowed) + source-encoding gate
bun run typecheck    # tsc --noEmit across all workspaces
bun run build        # ensure all packages compile
bun run test         # vitest across all workspaces
```

Run them in this order: lint → typecheck → build → test. Fix each failure before moving to the next gate. A commit that breaks any gate must not land on `main`.

`check` also runs [`scripts/check-encoding.ts`](scripts/check-encoding.ts), which
fails if any tracked source file is **binary as far as git is concerned**. That is
not a style rule. A single stray NUL byte reached a security fix in
`login-rate-limit.ts` and passed every other gate — a NUL inside a template
literal is valid TypeScript, so Biome, `tsc`, the build and all 16 test tasks were
green. What it broke was review: git calls such a file binary, so GitHub renders
"Binary file not shown" instead of a diff, and the reviewer of a security PR could
not see what changed.

The gate asks git (`git ls-files --eol`, checking **both** the index and worktree
columns) rather than scanning for NUL itself, because git's verdict is the one
that decides whether a diff renders. A genuinely binary asset is allowed by adding
its extension to `BINARY_EXTENSIONS` in that script — an exemption argued in a
diff, like `run-kind-exempt`.

**CI is weaker than this gate — that is deliberate, and it is on you.** `.github/workflows/ci.yml` runs typecheck, lint, test and the browser tests, but **not `bun run build`** (only `apps/web` is built, for the browser tests). Another build break passes CI. Run all four locally.

**One idiom for workspace commands.** Use `bun run --cwd <path> <script>` (e.g. `bun run --cwd apps/web typecheck`). `bun --filter '@ai-agents-observability/web' <script>` also works and appears in `README.md`; prefer `--cwd` in new docs and scripts so there is one form to learn.

## Commit and PR titles (release automation)

Use [Conventional Commits](https://www.conventionalcommits.org/) for **every commit subject and PR title**. GitHub squash-merges PRs in this repository, so the PR title becomes the commit subject on `main`; that title is what `scripts/prepare-release.sh` reads to choose the next version and build the changelog.

| Prefix | Release effect |
|---|---|
| `feat:` or `feat(scope):` | minor |
| `fix:`, `perf:`, `refactor:` (scope optional) | patch |
| `feat!:` or `feat(scope)!:` | major |
| `docs:`, `chore:`, `test:`, `ci:`, `style:` | none |
| `fix(release):`, `fix(ci):` | none |

Use lowercase types, an optional concise scope, and a space after the colon: `feat(deploy): add production env template`. Choose the type from the user-visible effect, not the files touched. In particular, do not label a feature `chore:` merely because it changes configuration or infrastructure.

For a breaking release, put `!` in the subject/PR title. The current parser reads commit **subjects only**, so a `BREAKING CHANGE` footer in the commit or PR body does not trigger a major bump.

The release workflow owns `release/vX.Y.Z` branches and `chore: release vX.Y.Z` PRs. Do not create, rename, or repurpose those manually. See [`docs/deploy/release-process.md`](docs/deploy/release-process.md) for the full process.

## Architecture

`ai-agents-observability` ingests per-event telemetry from AI coding agents on developer machines (seven have working adapters: Claude Code, opencode, Codex, Gemini CLI, Copilot CLI, Pi and omp), archives full session transcripts, correlates work to GitHub PRs/teams, and exposes dashboards for three audiences: individual devs ("My Agents"), team leads, and org-level stakeholders. See [`DESIGN_DOC.md`](DESIGN_DOC.md) for the canonical scope statement.

**Agent-neutrality is a live constraint, not an aspiration.** New capabilities branch on `agent_type`, use the `<agent>:<tool>` naming convention, and drive user-facing copy from the agent label. Don't write "Claude Code" into a user-facing string or a schema field that any agent flows through.

| Workspace | Runtime | Purpose | HTTP? |
|---|---|---|---|
| `apps/web` | Bun build → Next 16 standalone | dashboards, "My Agents", admin | yes |
| `apps/ingest` | `Bun.serve` (Hono) | telemetry intake + scheduled jobs | yes |
| `apps/github-app` | `Bun.serve` (Hono) | GitHub webhook receiver — PR enrichment | yes |
| `apps/mcp` | `Bun.serve` (Hono) | MCP server (`/mcp`) and OAuth 2.1 authorization server; **single replica** | yes |
| `apps/hook` | single-binary CLI (`bun build --compile`) | runs on dev machines; **not** a server | no |
| `infra/migrations-runner` | Bun + Prisma | `applySqlMigrations()` once per stack boot, then exits | no, by design |
| `packages/auth` | — | `currentUser()`, session decode, JWT issuance. **Not NextAuth** | — |
| `packages/db` | — | Prisma 7 client + schema + SQL migration runner | — |
| `packages/queries` | — | the read side: `*-queries.ts`, the `run_kind`-guarded accessors. Node-compatible; never imports `actions` | — |
| `packages/access` | — | pure authorization decisions shared by web and mcp | — |
| `packages/actions` | — | the write side: domain actions with audit inside the transaction | — |
| `packages/oauth` | — | OAuth 2.1 server functions (codes, tokens, consent, confirmations) | — |
| `packages/github` | — | Octokit wrapper — shared by web + github-app | — |
| `packages/redaction` | — | secret/PII scrub, applied before transcripts hit S3 | — |
| `packages/schemas` | — | the zod wire contract for telemetry events, plus the pure definitions more than one workspace must agree on | — |

### Migrations — the "runner" pattern

Unlike most workspace repos (which migrate from each app's `docker-entrypoint.sh`), a **dedicated `infra/migrations-runner/` one-shot container** runs them once and exits 0; every service gates on its `condition: service_completed_successfully`. With four services needing the same schema state, migrate-on-boot in each would race or need careful ordering.

**Before you change `schema.prisma`, read [`packages/db/AGENTS.md`](packages/db/AGENTS.md)** — the squashed init migration drifts silently if you patch it, and the recovery is a database reset.

## Key conventions

- **Bun, not Node.** The runtime is Bun (Bun.serve for HTTP, bun build for compile, bun run for scripts). Don't add Node-specific build steps; don't introduce npm/yarn/pnpm to bun-only workspaces.
- **Turbo + workspace foreach.** Cross-package commands go through `turbo run …`. When adding a new app or package, add it to `turbo.json` so cache + dependency ordering work.
- **`/health`** is the canonical liveness path on web, ingest, github-app and mcp. Public, no DB call, returns build metadata.
- **MCP server (`apps/mcp`) is a single replica.** Its MCP sessions live in process memory, so a second replica splits them; helm uses `Recreate`. Tools are reached only through the registry pipeline, and tier-2 writes need web approval, never elicitation. See [`apps/mcp/AGENTS.md`](apps/mcp/AGENTS.md) and [`docs/mcp/DESIGN.md`](docs/mcp/DESIGN.md).
- **Migrations live in `packages/db/`** and apply via the `infra/migrations-runner/` container — **not** in app entrypoints. Relational changes go through Prisma; what Prisma can't model goes in a numbered file under `packages/db/sql/migrations/`. Details and the drift trap: [`packages/db/AGENTS.md`](packages/db/AGENTS.md).
- **TimescaleDB persists to a bind mount** (`./data/postgres`), as do Garage (`./data/garage`, the bundled S3 store), Prometheus, and Grafana. A legacy `./data/minio` may still exist on upgraded installs; never delete it in code (`scripts/migrate-minio-to-garage.sh` only reads it). The stack runs the `timescale/timescaledb` image (standard Postgres uid handling), so bind mounts are intentional and keep all stack state under `./data/` for easy backup/inspection. (The older `timescaledb-ha` image required named volumes for uid reasons; that constraint no longer applies.)
- **`apps/web` uses `@ai-agents-observability/auth`** — never introduce NextAuth. Use `currentUser()` from `apps/web/src/lib/auth.ts` in server components / route handlers (see [`apps/web/AGENTS.md`](apps/web/AGENTS.md) for the full conventions).
- **Redaction runs before S3 writes.** Transcripts pass through `packages/redaction` first — never write raw transcripts to the object store. New telemetry shapes that carry user-pasted content must add their own redaction rules to that package.
- **`packages/schemas` is the truth** for telemetry event shapes. The hook CLI, ingest, and web all import from there. Don't redeclare event types app-locally.
- **A definition two workspaces must agree on lives in `packages/schemas`, not in whichever one wrote it first.** `toolCategory()` (P14-002), the cost-attribution arithmetic (P14-011), `judgeCostUsd`, `estimateRoutingSavings` and the trajectory scorers are all there because a second caller — usually `packages/db/src/seed.ts`, which cannot depend on an app — would otherwise reimplement them. A seed that recomputes production's arithmetic is how a fabricated number survives review: every query gets written against it and agrees with it. Adding a caller is the fix; retyping the definition is the bug.
- **Production env file** — `.env.production.example` carries `@` tags read by `scripts/env-tool.py` (vendored; never edit it here). Use `scripts/prod-env.py`, which strips them from the env file: services load it with `format: raw`, so a same-line comment becomes part of the value. A new required production variable needs an `@required` tag.
- **Service-side env validation** — each app's `loadConfig()` (Zod-validated) is the only place that touches `process.env`. Missing config is a startup failure, not a runtime crash.
- **Check task status before assuming a feature is signed off.** [`tasks/INDEX.md`](tasks/INDEX.md) is the source of truth for what is `done` vs `ready` vs `review` — the roadmap prose in `README.md` / `PLAN.md` is a convenience copy and has drifted before. Caveats live in the individual task files.
