# packages/db — agent notes

> `CLAUDE.md` here is a symlink to this file. Edit `AGENTS.md`.
>
> **Root rules still apply.** Claude Code concatenates this file with the repo-root
> [`AGENTS.md`](../../AGENTS.md); some other agents load only the *nearest* file.
> The invariants most expensive to lose are restated here for that case:
> four gates before every commit (`bun run check` → `typecheck` → `build` → `test`),
> and `packages/schemas` is the only source of telemetry event shapes.

Prisma 7 + **TimescaleDB**. Schema at `prisma/schema.prisma`; client generated to
`src/generated/client` (gitignored — `postinstall` runs `db:generate`).

## Two migration layers, one runner

Migrations are applied by the one-shot `infra/migrations-runner/` container, **not**
by app entrypoints. It waits for Postgres health, runs both layers, exits 0; the other
services gate on `condition: service_completed_successfully` in compose. With four
services needing the same schema state, migrate-on-boot in each would race.

`src/deploy.ts` (`bun run db:deploy`) is the same path for local use.

| Layer | Lives in | Applied by | Holds |
|---|---|---|---|
| 1. Relational | `prisma/migrations/20260814000000_init/` + later directories | `prisma migrate deploy` | Everything Prisma models |
| 2. Custom SQL | `sql/migrations/NNNN_*.sql` | `applySqlMigrations()` (`src/sql-migrate.ts`) | Everything it can't |

Layer 2 runs **after** layer 1, in filename order. Each file runs **once**:
`applySqlMigrations()` tracks applied filenames in `_db_sql_migrations` and skips
any file already recorded there, so a file does not re-run on later boots.
Files still use `IF NOT EXISTS` / `CREATE OR REPLACE` as belt-and-braces for a
half-applied file (a crash mid-transaction), not because the file is expected to
run twice — don't rely on "it'll just re-apply" reasoning when writing one, and
never clear `_db_sql_migrations` to force a re-run.

## The drift trap — read this before touching `schema.prisma`

The relational layer is a **single squashed init migration** (phase migrations
were merged while nothing was deployed). Prisma's idempotency check is
**name-based**: editing `migration.sql` after it has been applied to a database is
silently ignored, and your local DB drifts from the schema with no error.

> **The project is no longer pre-deployment, and that changes what "reset" costs.**
> Tagged releases ship pre-built production images, so databases exist that you
> cannot reset — a reset wipes all telemetry. The reset below is the procedure
> for **your local database**. It is *not* available to someone upgrading, and an
> upgrade never re-runs an edited init migration.
>
> This was learned the expensive way three times: `HOOK_TOKEN_REVOKED` and
> `ADMIN_JOB_TRIGGERED` (#210) and `ADMIN_JOB_CONFIG_CHANGED` (#239, shipped in
> v2.5.0) were all added by editing the init migration, and every upgraded
> install silently lacked them. `sql/migrations/0004_audit_action_catchup.sql`
> repairs those and is now **frozen**. **A new enum value (or any other Prisma
> change) goes in a NEW Prisma migration directory — see "After the first
> release" below — never in the init migration and never in `0004`.**

## After the first release: init + an append-only list of Prisma migrations

The model is now **a squashed init plus an append-only list of Prisma migration
directories**. Prisma tracks applied migrations by directory name, so a *new*
directory runs exactly once on every fresh and every upgraded database, and
`prisma migrate dev` keeps working. Rules:

- A `schema.prisma` change after release = a new `prisma/migrations/<ts>_<name>/`
  directory (`prisma migrate dev --create-only`, or `prisma migrate diff
  --from-migrations ./prisma/migrations --to-schema ./prisma/schema.prisma
  --script` when the engine download is blocked). Never edit the init migration
  or any directory that has been applied anywhere.
- **Hand-harden the generated SQL before it is ever applied**: `CREATE TABLE IF
  NOT EXISTS`, `CREATE [UNIQUE] INDEX IF NOT EXISTS`, `ALTER TYPE ... ADD VALUE
  IF NOT EXISTS`, and every foreign key inside a `DO $$ ... IF NOT EXISTS
  (SELECT 1 FROM pg_constraint WHERE conname = '...') ... $$` block, keeping
  Prisma's names. Do not *use* a new enum value in the same file. This is layer
  1, so the layer-2 `parseSqlStatements` splitting limits do not apply.
- New `AuditAction` values go in such a directory, appended at the end of the
  enum. `test/audit-action-catchup.test.ts` checks `0004`'s frozen list followed
  by every post-init directory's `ADD VALUE` list equals the enum in order, and
  that every `ADD VALUE` has `IF NOT EXISTS`. On a database upgrading from before
  `0004`, enum *order* can differ from a fresh install; nothing orders by it.
- `prisma migrate diff --from-migrations ./prisma/migrations --to-schema
  ./prisma/schema.prisma --exit-code` must exit 0 (empty). `test/oauth-migration.test.ts`
  (DB-gated, part of `test:db`) asserts that, plus fresh vs upgraded vs
  applied-twice convergence; `test/oauth-schema-parity.test.ts` is its text-only
  guard.
- First user: `20261128000000_mcp_oauth` (MCP/OAuth 2.1 server): `oauth_clients`,
  `oauth_authorization_requests`, `oauth_authorization_codes`, `oauth_tokens`,
  `oauth_consents`, `oauth_confirmations`, `audit_log_context` and eight
  `AuditAction` values. `audit_log_context` is a **side table** keyed by
  `audit_log.id` because adding columns to the Prisma-managed `audit_log` from
  layer 2 is forbidden; every audit row written through MCP gets a context row
  (channel, client, token jti, request id, tool) in the same transaction.
  String columns (`kind`, `channel`) are validated in code: no Prisma enums, no
  CHECK constraints (Prisma cannot model them).

- Second user: `20261129000000_grant_denied_audit` adds `AuditAction.GRANT_DENIED`
  (a refused/denied access grant, e.g. refused self-approval; before this it was
  mis-audited as `GRANT_REQUESTED`). `test/grant-denied-migration.test.ts` is its
  text guard. One `ADD VALUE IF NOT EXISTS` and nothing else: the template for a
  future enum-only change.

- Third user: `20261130000000_oauth_fk_indexes` (REVIEW-db B1/M5): `client_id`
  indexes on the OAuth child tables (all `ON DELETE CASCADE` from `oauth_clients`;
  without them every deleted client scanned each child table and OAuth GC wedged),
  plus `oauth_authorization_codes(user_id)`. Index-only, `CREATE INDEX IF NOT EXISTS`,
  and it starts with a session-level `SET lock_timeout`/`statement_timeout` and ends with
  `RESET`s (see below). `test/oauth-fk-indexes-migration.test.ts` is its text guard;
  `oauth-migration.test.ts` (e)/(e2) drive the real `prisma migrate deploy` behind a
  writer lock and prove it fails fast (and that `SET LOCAL` would not).

- Fourth user: `20261201000000_oauth_token_absolute_expiry` adds
  `oauth_tokens.absolute_expires_at` (NOT NULL, the family's absolute end copied onto
  every row at mint). It lets OAuth GC delete each expired row on the existing
  `expires_at` index instead of keeping every row of a live family as a deadline anchor
  (REVIEW-final N1).

- Fifth user: `20261202000000_stepup_denied_audit` adds `AuditAction.MCP_STEPUP_DENIED`
  (the owner denied a tier-2 step-up approval in the web UI; written in the same
  transaction as the deny, ids only). Enum-only, `ADD VALUE IF NOT EXISTS`, no table
  lock so no `lock_timeout`. `test/stepup-denied-migration.test.ts` is its text guard.

- Sixth user: `20261203000000_profile_updated_audit` adds `AuditAction.PROFILE_UPDATED`
  (an own-profile change, written in the same transaction as the change; justification
  names the changed FIELDS only, never values). Its MCP-channel rows are the durable count
  behind `me_update_profile`'s 5-per-day limit, scanned via `audit_log_actor_user_id_ts_idx`.
  Enum-only, `ADD VALUE IF NOT EXISTS`. `test/profile-updated-migration.test.ts` is its text
  guard; `oauth-migration.test.ts` (h) is the DB-gated apply-twice case.

- Seventh user: `20261222000000_auth_token_machine` adds the nullable
  `auth_tokens.machine_label` and `auth_tokens.last_used_at`, set on HOOK tokens only, so a
  user can tell their machines apart before revoking one.

### Applied migrations are pinned (REVIEW-db M4)

`test/migration-checksums.test.ts` compares the sha256 of every
`prisma/migrations/*/migration.sql` with `test/fixtures/migration-checksums.json`. Editing
an applied directory (which Prisma silently ignores on upgraded databases, and which
`migrate diff` does not catch because the schema then matches) now fails the test. A
**new** directory fails it too until you pin it, on purpose, in the same diff:

```bash
bun run packages/db/scripts/update-migration-checksums.ts
```

If that changes an EXISTING entry, you edited an applied migration: revert it and put
the change in a new directory.

### Upgrade locking (REVIEW-db M5, REVIEW-final N3)

**A Prisma migration directory is NOT one transaction.** Prisma 7 applies the statements
of a `migration.sql` without an enclosing transaction (verified: a probe directory
`CREATE TABLE probe; SELECT 1/0;` fails with P3018 and leaves `probe` behind). Consequences:

- **`SET LOCAL` is a silent no-op** there (Postgres only warns "can only be used in
  transaction blocks"). Use session-level `SET lock_timeout = '10s'` /
  `SET statement_timeout = ...` at the top and `RESET` them at the end. The runner applies
  a directory on one connection, so the session setting holds (proven against the real
  `prisma migrate deploy` in `test/oauth-migration.test.ts` (e), with (e2) as the control
  showing `SET LOCAL` waits behind the lock). Never test this by feeding the SQL to
  `$executeRawUnsafe`: a multi-statement simple query is an implicit transaction and passes
  vacuously.
- **Every statement must be idempotent** (`IF NOT EXISTS`, guarded `DO` blocks,
  `UPDATE ... WHERE col IS NULL`), because a failure part-way leaves the earlier
  statements applied and the retry re-runs them all.

`migrations-runner` runs **before** the services are recreated, so the old
`web`/`ingest`/`mcp` are still writing. New directories that take table locks (index
builds, FK adds, `ALTER TABLE`) begin with the session-level `lock_timeout`, so an upgrade
fails fast instead of queueing behind a long writer and, in turn, queueing every later
writer behind itself. A failed attempt is recorded as failed; later deploys then refuse
with **P3009** until a human runs:

```bash
prisma migrate resolve --rolled-back <directory>   # then re-run migrations-runner
```

Hardened migrations are safe to retry. Operator guidance (for `docs/deploy/mcp.md` and
`docs/deploy/release-process.md`): for a release that adds the MCP tables, stop or scale
to zero `web`, `ingest` and `mcp` before running the runner, or retry after the
`P3009` recovery above. `20261128000000_mcp_oauth` has no `lock_timeout`; it takes
`SHARE ROW EXCLUSIVE` on `users` and `audit_log`, so quiesce writers for that one.

The MCP directories `20261128` (comment only) and `20261130` (the `SET LOCAL` fix) were unreleased when
they were corrected; their pinned checksums were
regenerated with `bun run packages/db/scripts/update-migration-checksums.ts`. Once a
release ships them that is no longer allowed: a later fix is a new directory.

The reset procedure below is still the way to reset **your local database**, but
a local database that already ran `db:deploy` does not need it for a change made
as a new directory: `bun run db:deploy` applies the new directory.

So whenever the **init migration** would have changed (it must not any more), or
you want a clean local database, **reset it — don't patch it**:

```bash
bun run docker:infra:down:v   # DESTRUCTIVE — wipes ./data volumes
bun run docker:infra:up
bun run db:deploy
bun run db:seed               # optional
```

## What belongs in `sql/migrations/`, and what doesn't

The rule is **not** "no `ALTER TABLE`" — it is **"nothing Prisma could have modelled."**

`events` is a TimescaleDB hypertable and does not appear in `schema.prisma` at all, so
`ALTER TABLE events ADD COLUMN IF NOT EXISTS …` is correct here, and `0001_init.sql`
creates the whole table this way. What's forbidden is patching a **Prisma-managed**
table from this layer to dodge the reset above — that produces a schema Prisma can no
longer regenerate.

**One Prisma migration; a forward-only chain of SQL files.** The relational layer
is a single squashed Prisma-generated migration, and a change to `schema.prisma`
is regenerated into it, never hand-patched. Anything Prisma cannot model goes in
the custom layer — not folded into the Prisma migration, where the next
regeneration would drop it. The custom layer started as one file and **grows by
appending a new numbered file**; `0001_init.sql` is closed.

Current files — **six**:

- `0001_init.sql` — everything Prisma cannot model, in one file: the `events`
  hypertable (all columns, including `run_kind`, `notification_kind`,
  `tool_target_hash`, `tool_action`, the two P14-004 attribution columns
  `attributed_cost_usd` / `downstream_cost_usd`, and P14-006's `tool_use_id`)
  with its indexes — among them the partial `events_session_tool_use_id_idx` the
  turn-linkage job reads — its compression policy (there is **no** retention policy:
  `events` is kept forever, and only transcripts age out, through ingest's
  `sweep-retention`); the three
  continuous aggregates, each defined **once** and already filtered to
  `run_kind = 'INTERACTIVE'`; the `transcript_index` FTS table with its
  generated `tsvector`; two things Prisma cannot express on a Prisma-managed table
  (the partial `sessions_run_kind_idx`, and `NOT NULL` on the `redaction_flags`
  scalar list); the built-in alert-rule seeds; the `scores` unique index, which
  needs `NULLS NOT DISTINCT` (P13-013) and so has no `@@unique` in
  `schema.prisma` at all; and the `interactive_sessions` / `interactive_events`
  views that carry the `run_kind` guard (P13-012).
- `0002_secret_exposure_rule.sql` — seeds the `secret_exposure` alert rule
  (Phase 16 S1), disabled by default. A forward-only numbered file rather than a
  fold into `0001_init.sql`, because `0001` is closed.
- `0003_team_spend_spike_rule.sql` — seeds the `team_spend_spike` alert rule
  (Phase 16 C2), disabled by default. Same rationale as `0002`.
- `0005_mcp_token_reuse_rule.sql` — seeds the `mcp_token_reuse` security alert rule
  (M37; fires on `MCP_TOKEN_REUSE_DETECTED` audit rows), **enabled** by default,
  threshold 1 over 24 h. Same forward-only rationale as `0002`.
- `0006_mcp_stepup_denied_burst_rule.sql` — seeds the `mcp_stepup_denied_burst` security
  alert rule (fires on per-user bursts of `MCP_STEPUP_DENIED` rows), **enabled** by default,
  threshold 3 / windowMinutes 15, `cadence_minutes` 1440 (the job is daily; nothing reads it). Same forward-only rationale as `0002`; `0005` stays closed.
- `0009_ingest_jobs_repair.sql` — data repairs plus one column: deletes the `__empty__`
  placeholder rows of `transcript_index`, adds `transcript_index.indexed_at` (NULL on rows
  that predate it, so the job indexes them once more), and turns off a `send-report-digest`
  job that still has its seeded settings.
- `0004_audit_action_catchup.sql` — **the repair for this file's own trap.**
  Three `AuditAction` values were added by editing the squashed init migration
  *after* this schema had shipped (`HOOK_TOKEN_REVOKED` and
  `ADMIN_JOB_TRIGGERED` in #210; `ADMIN_JOB_CONFIG_CHANGED` in #239, released in
  v2.5.0). Prisma's check is name-based, so an upgrading database skips all
  three and is left missing values the application writes — and because
  `writeAuditLog` never throws, the result was a *silently missing audit row*
  rather than an error. The file re-asserts every value with
  `ADD VALUE IF NOT EXISTS`, so it is a no-op on a fresh database and repairs an
  upgrade from any past release. `test/audit-action-catchup.test.ts` fails if it
  drifts from the enum or if a statement loses its `IF NOT EXISTS`.

  That second guard protects the **fresh-install** path, which is the
  counter-intuitive part. This file runs once per database (the runner records
  it in `_db_sql_migrations`), and on a fresh database layer 1 has already
  created `AuditAction` complete — so every value here already exists. A bare
  `ADD VALUE` therefore fails on its first and only application (`ERROR: enum
  label "..." already exists`), aborting the wrapping transaction and stopping
  `migrations-runner`, and with it every service gated on it. The common path is
  the one that breaks.

  **This is the exception, not a new pattern.** An enum value is the one thing
  Prisma models that can be repaired forward safely, because `ADD VALUE` is
  additive and order-independent at the end. A changed column, index or
  constraint cannot be patched this way — for those the reset below is still the
  only correct answer, which is why the rule against patching Prisma-managed
  objects from this layer stands.

**The `SELECT *` rule survives the squash, and still binds.** `interactive_events`
is `SELECT * FROM events WHERE run_kind = 'INTERACTIVE'`, and Postgres expands the
star **at view-creation time**, freezing the column list into the rewrite rule. In
`0001_init.sql` every column exists before the view is created, so a fresh
database is fine. But **a new numbered migration that adds an `events` column must
carry its own `CREATE OR REPLACE VIEW interactive_events …` in the same file**, or
the column is invisible to every human-facing read in `apps/web`, which names the
view rather than the base table. That rule is not advice: it is why the folded
`0003_tool_cost_attribution.sql` and `0004_live_turn_linkage.sql` each carried
one, and why folding them let both of those statements go away.

**Squashed four times, all pre-deployment.** 2026-08-26 (P14-009) folded
`0003_tool_cost_attribution.sql` (P14-004) and `0004_live_turn_linkage.sql`
(P14-006) back into `0001_init.sql` — three `ALTER TABLE events ADD COLUMN`s
became columns of the `CREATE TABLE`, their `COMMENT ON COLUMN`s and the partial
`events_session_tool_use_id_idx` came with them, and both files'
`CREATE OR REPLACE VIEW interactive_events` was **dropped**: that statement
existed only because the columns arrived after the view, and `0001`'s own
`CREATE VIEW` now creates with them in place.
`0002_tool_category_backfill.sql` was **deleted rather than folded** — it was a
pure `UPDATE events SET tool_category = CASE …` over rows ingested before
P14-002, every producer now stamps the real category at write time, and a
database created from `0001` has no such rows; folding a data backfill into a
schema file leaves dead SQL that runs on every fresh database forever. (Checked
against the seed rather than assumed: after `db:seed`, every `PostToolUse` row
with a `tool_name` already carries a real taxonomy value — `exec`, `fs_write`,
`search`, `mcp`, … — and the only NULL `tool_category` rows have no `tool_name`,
so they fall outside the deleted file's `WHERE` clause anyway.)
Verified against a real database, not by reading:
  - **Both layers applied to a completely empty database from scratch**, and again
    on a second empty database for the pre-squash chain, so the two could be
    compared.
  - **`pg_dump --schema-only` diff, pre-squash vs post-squash: 2465 lines, 26
    changed lines, and every one of them accounted for.** Two are pg_dump's own
    per-run `\restrict`/`\unrestrict` nonce. The rest are *position only*: the
    three folded columns now sit in their logical groups inside `events`
    (`tool_use_id` with the other `tool_*` columns, the two attribution columns
    after `cost_usd`) instead of appended after `metadata`, `interactive_events`
    mirrors that order, and the three `COMMENT ON COLUMN` statements are emitted
    in the new attnum order with byte-identical text. That is exactly what
    folding an `ALTER TABLE ADD COLUMN` into a `CREATE TABLE` does. **No index,
    constraint, default, nullability, type, view definition or continuous
    aggregate differed.** Nothing depends on physical position: every writer
    (`apps/ingest/src/lib/insert-events.ts`, `src/seed.ts`, the DB-gated tests)
    names its columns explicitly, and every reader goes through Prisma or a named
    `SELECT`.
  - **TimescaleDB state compared separately**, because `pg_dump` does not carry
    it: `timescaledb_information.hypertables`, `.compression_settings`, `.jobs`
    and `.continuous_aggregates` (including each cagg's stored `view_definition`)
    are **identical** across the two databases — same segmentby/orderby, same
    7-day compression policy, same three refresh policies.
  - **The views were checked through `information_schema.columns`, not by reading
    the SQL** — the failure mode here ships columns nothing can read.
    `interactive_events` has 38 columns, exactly as many as `events`, and carries
    `attributed_cost_usd`, `downstream_cost_usd` and `tool_use_id`.
  - **Prisma layer untouched and still regenerating identically**: `prisma migrate
    diff --from-migrations ./prisma/migrations --to-schema ./prisma/schema.prisma`
    against a shadow database reports an **empty** diff, and regenerating from
    scratch (`--from-empty --to-schema`) produces **118 statements, matching the
    committed `20260814000000_init` exactly** — same count, and byte-identical
    once normalized for statement order.
  - **The three DB-gated suites that had never run anywhere all pass**:
    `packages/db/test/schema.test.ts` (11), plus
    `apps/ingest/test/reprice-events.db.test.ts` (6) and
    `compute-cost-attribution.db.test.ts` (6). At the time, they had to be run
    one file at a time — given one database they interfered, because both
    ingest suites decompress and recompress chunks of the same `events`
    hypertable and refresh the same continuous aggregates, so in parallel they
    either deadlocked or read each other's compressed-chunk counts. That was
    pre-existing and unrelated to the squash: it reproduced identically
    against the pre-squash schema, and `bun run test` never hit it because
    these suites skip with no `DATABASE_URL`.
    **[P14-014](../../tasks/P14-014-db-test-isolation.md) fixed this.**
    `apps/ingest/vitest.config.ts` puts the two `*.db.test.ts` files in their
    own vitest project with `fileParallelism: false`, so they always run
    serialized against each other — under `bun run test`, `bun run test:db`,
    or any other invocation — while the ~30 non-DB ingest files keep running
    at full parallelism. `schema.test.ts` was also found to run an *unscoped*
    `deleteMany()` in its cleanup (no `where` clause on `sessions`/`users`/…),
    which would have cascade-deleted a sibling suite's `events` fixture rows
    (`events.session_id` cascades on session delete) had the three ever shared
    a database; it is now scoped to the rows the suite itself created. CI now
    runs all three: a `db-tests` job in `.github/workflows/ci.yml` boots a
    `timescale/timescaledb` service container, runs `bun run db:deploy`, then
    `packages/db`'s `test` and `apps/ingest`'s `test:db`.
  - `bun run db:seed` completes cleanly against the consolidated schema, and the
    three new columns are selectable through `interactive_events`.

2026-08-21 folded the
`disallowed_model` alert seed (P10-005) into `0001_init.sql`'s existing
disabled-by-default seed block rather than leaving it as a second numbered file,
and verified the Prisma layer against a regenerated one: pushing `schema.prisma`
into a throwaway database and diffing it back produced **118 statements matching
the committed migration exactly**, differing only in statement order and in
explicit `ASC` on index columns (the default, and an artifact of the
introspection route). Both layers were then applied to an empty database from
scratch to confirm they still stand alone.

**Squashed twice before that, both times pre-deployment.** 2026-08-18 folded the P13-012 and
P13-013 files back in, and collapsed the Prisma layer to a single regenerated
`20260814000000_init` — so the two layers are one file each again. Verified rather
than assumed: a `pg_dump` diff of the pre- and post-squash schemas over 1054
normalized lines showed **one** difference, the physical column order of `scores`
(`period_start`/`period_end` now sit in schema-declaration order instead of
appended at the end, which is what folding an `ALTER` into a `CREATE` does).
Indexes and constraints were byte-identical, and the sole writer
(`scoreUpsertSql`) names its columns explicitly, so nothing depends on position.

**Squashed 2026-08-14, pre-deployment**, from nine incremental files. The old chain
created the three continuous aggregates and then dropped and recreated them twice
more within the same deploy (`0001` → `0005` → `0008`). That was slow, it destroyed
materialized history that only a manual `refresh_continuous_aggregate` could
rebuild, and it **intermittently failed the deploy outright** with
`tuple concurrently deleted` when Timescale's background workers raced the second
rebuild. Defining each aggregate once removed all three problems, and the resulting
schema was verified byte-identical to the one the old chain produced.

Add a **new numbered file** for any future change rather than editing this one or
re-dropping anything in it. That four squashes happened is not a standing licence:
each was an explicit owner decision, taken while nothing was deployed anywhere.
The moment this schema exists in an environment, folding stops being free — an
edit to an applied file is invisible to Prisma's name-based idempotency check and
never runs.

### ⚠️ After a squash, every existing local database MUST be reset

**This is not optional and it fails silently.** `applySqlMigrations()` skips any
filename already recorded in `_db_sql_migrations`. An existing database has
`0001_init.sql` recorded, so the rewritten file **will not re-run**, and the
deleted `0002`/`0003`/`0004` are already recorded too. The result of *not*
resetting is a database that still has the right columns (from the old `0003` /
`0004`) but is now indistinguishable, to the migration runner, from a fresh one —
and any future edit to `0001` will silently never reach it. Do not try to repair
this by deleting rows from `_db_sql_migrations`: that re-runs the whole init file
against a populated database. **Reset:**

```bash
bun run docker:infra:down:v   # DESTRUCTIVE — wipes ./data (Postgres + Garage object store + Grafana)
bun run docker:infra:up
bun run db:deploy
bun run db:seed               # optional
```

The same applies to any database not managed by the compose stack: drop it and
re-run `bun run db:deploy` against an empty one.

`sql/prototypes/` is **not applied by anything** — `prototype_semantic_search.sql` is
the gated pgvector spike declined in P7-007. Leave it out of the numbered sequence.

## Conventions

- **Enums are `UPPER_SNAKE_CASE`** (`OrgRole.ORG_ADMIN`, `AgentType.CLAUDE_CODE`).
  `packages/schemas` uses the same casing, so `agent_type` flows hook → ingest → DB
  with no translation layer. Don't add one.
- **`AgentType` has three definitions that must agree**: `AGENT_REGISTRY` in
  `packages/schemas`, the Prisma enum here, and the init migration's `CREATE TYPE`.
  `test/agent-type-parity.test.ts` fails if they drift — it reads the migration as
  TEXT on purpose, because Prisma's name-based idempotency check cannot see an
  edited-after-applied migration (see the drift trap above). **Append** new values;
  reordering rewrites the on-disk Postgres enum.
- **Forward-only.** Never edit a merged migration; backfills are their own file.
- **The seed may only write columns a producer writes.** `src/seed.ts` is the
  data almost every review, demo and screenshot is taken against, so a column it
  fabricates makes a query filtered on that column look alive right up until it
  meets real telemetry. That is not hypothetical: seeding `model` onto
  `PostToolUse` rows kept six routing reads — including an enabled alert — dead
  and unnoticed for the whole life of the feature (P14-005). The per-turn LLM
  columns (`model`, the four token counts, `cost_usd`) belong on the `Stop` that
  closes a turn and nowhere else; `test/seed-event-shape.test.ts` fails if one
  reappears elsewhere.
- **Seeded team slugs are `<org>/<slug>`**, as `sync-teams` stores them. Flat ones hid that the
  team pages could not open a real team; `test/seed-team-slugs.test.ts` keeps them that way.
- **The seed may not reimplement a derived number either.** Same failure mode
  from the other direction: a seed that recomputes production's arithmetic
  locally produces numbers that agree with the queries reviewed against them and
  with nothing else. So `finalizeTelemetry()` gets `events.attributed_cost_usd`
  and `events.downstream_cost_usd` by calling `computeSessionAttribution` from
  `packages/schemas` — the same function `apps/ingest`'s
  `compute-cost-attribution` job calls (P14-011) — exactly as it gets
  `tool_category` from the shared `toolCategory()` (P14-002). The two columns are
  **two lenses on the same dollars, never additive**, neither may feed
  `sessions.total_cost_usd`, `pr_rollups.total_cost_usd` or a cost cagg, and NULL
  means *not attributed*, never $0.00. `test/seed-cost-attribution.test.ts` binds
  all of that to the seed's write path.
- **One tool call is two event rows**, a `PreToolUse` and a `PostToolUse`, and both carry
  the tool block. `src/tool-calls.ts` holds the only SQL definition of "one call",
  "failed" and "outcome known"; `packages/queries` and ingest's `compute-subject-scores`
  share it. It sorts on a hash of the call id for speed;
  `packages/queries/test/tool-calls-equivalence.db.test.ts` holds it to the plain definition,
  so run that suite after any change. The seed writes both halves (`seedCompanionEvents`), plus a few Claude Code
  calls with only the first, as installs that predate failure capture have.
- `prisma migrate dev` needs the Prisma engine download, which is **egress-blocked in
  CI sandboxes**. Regenerate locally, commit the result.
- Scripts take `--env-file=../../.env`; `db:generate` deliberately runs with
  `DATABASE_URL=dummy` so it works with no database up.
