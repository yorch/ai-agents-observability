# packages/queries — agent notes

> `CLAUDE.md` here is a symlink to this file. Edit `AGENTS.md`.
>
> **Root rules still apply.** Claude Code concatenates this file with the repo-root
> [`AGENTS.md`](../../AGENTS.md); some other agents load only the *nearest* file.
> The invariants most expensive to lose, restated here:
> - **Node-compatible, no framework.** Never import `next/*`, `react`, `@/…`, `Bun.*`
>   or `bun:*`. Web (Node 24) and `apps/mcp` both import this package.
> - **`queries` never imports `actions`.** Writes depend on reads, not the reverse. Reads
>   must not gain a path to `registerProjections` or any other write.
> - **Every base-table read is guarded or argued.** Use the `getPrisma()` accessor, or
>   `getAllRunsPrisma(reason)` with a real reason. Raw SQL on `sessions`/`events` needs a
>   `run-kind-exempt:` comment within twelve lines.

The read side of the data plane: the `*-queries.ts` modules that web pages, server
actions and `apps/mcp` read tools call. Pure aggregation helpers (`stats`, `scores`,
`effectiveness`, `visibility`, `grant-policy`, `model-policy`, `attribution-coverage`)
live here too, so the same arithmetic is shared with `packages/schemas` consumers and
the seed.

## What it owns

- **Accessors** (`src/db.ts`): `configureQueries`, `getPrisma`, `getAllRunsPrisma`,
  `setQueriesDbForTesting`. The one place a Prisma client is constructed for reads.
- **Query modules** (`src/*-queries.ts`, `src/page-queries/`): sessions, search, me,
  org, team, reporting, PRs, routing, model policy, quality, security, knowledge,
  prompts, ROI, insights, trends, and cohort/scatter/oversight views.
- **Small-group suppression** (`src/small-groups.ts`). A row about fewer than
  `MIN_GROUP_USERS` (3) developers is one person's data, so a reader who may not see
  individuals does not get it. An org aggregate takes `canViewIndividuals`, selects the
  distinct `user_ids` behind each row and returns `holdBack(...)`, which also hides a second
  row when the total would give the first away. The query returns the unnamed remainder too
  (people without a team, sessions without a repo) and marks it with `isRest`; a list of
  teams also needs `wholePeople`, for people in two of them. The result is a `Held` list. It
  is not typed as an array, because "none" and "in total" are both wrong once a row is
  hidden: read it with `HeldRows` / `HeldStat` (web), `heldTotal`, or `shownRows` together
  with `hiddenNote(rows.hidden)`. A number that is withheld is `null`, never 0. A
  page, export or MCP tool with totals first asks `orgViewIsHidden`. Never do this only in a
  component: `apps/mcp` returns the same rows to a client. When the same items are added up in
  several tables at once (tickets by project, epic, type: `getJiraSpend`; calls by tool,
  category and server, uses by skill and team: `src/shared-totals.ts`) use `hideNested` or a
  plan from that file, or one table gives away what another hides. Pass `worth` so that the
  row given up to protect a small one is the least useful, not the top one. Such rows are in
  `hidden.others`: they are not about fewer than 3 developers, so never say that they are
  (`hiddenNote` words both). Days are decided once for all periods and filters
  (`src/hidden-days.ts`): a query of days uses `sessionDayPlan` or `callDayPlan`, never its
  own `holdBack`, and gives a viewer whole UTC days, no repo filter, no split by model and
  nothing by hour. `test/hidden-days.db.test.ts` subtracts every answer from every other; add
  a new one there. The limits are in `docs/reporting.md`. Exempt on purpose:
  headcounts, counts of PRs, and the total cost of PRs, which is always their full cost (say
  so with `PR_COST_NOTE`). A part of that cost (a repo, a week, a CI outcome, reverted work)
  is held back by who worked on the PRs (`src/pr-people.ts`).
- **Cost per model** (`src/model-usage.ts`): always `modelUsageSql` / `getModelUsage`, never
  `GROUP BY primary_model`, which credits a subagent's model to the main one.
- **`SUM(bigint)` is `numeric`** and arrives as a Decimal, whatever the row type says. Cast it
  `::bigint` when the type says `bigint`.
- **Counting tool calls**: read `events` for tool, skill, MCP or subagent counts through
  `toolCallsSql` / `skillInvocationsSql` (`packages/db/src/tool-calls.ts`), never by
  counting rows. A call writes a `PreToolUse` and a `PostToolUse` row that both carry the
  tool block, and an older failed Claude Code call has only the first. Error rates divide
  by `toolOutcomeKnownSql`, and are null ("not reported") when nothing is known.
  `sessions.tool_call_count` and the `daily_*` aggregates count completed calls only.
  `test/tool-calls.db.test.ts` and `test/agreement.db.test.ts` (`test:db`) check the surfaces
  against each other. Add a new one there.
- **Own audit feed** (`listOwnAuditLog` in `src/me-read-queries.ts`): the one read behind
  `/me/settings/audit` and `me_get_audit_log`. `memberProfile` in `src/team-queries.ts` is the one
  place that decides what a lead may see of a member (hidden sessions hide their transcripts).
- **Audit reads** (`src/audit-queries.ts`): `countDistinctToolCalls` counts distinct tool
  CALLS (by request id) an actor made in a window, from `audit_log` joined to
  `audit_log_context`. It backs the durable `org_search_transcripts` daily cap. These tables
  are not `run_kind`-scoped, so the module carries no guard, and it throws when the count
  cannot be read (callers fail closed).
- **Pure helpers**: `pagination.ts`, `time.ts`, `stats.ts`, `scores.ts`,
  `effectiveness.ts`, `visibility.ts`, `grant-policy.ts`, `attribution-coverage.ts`,
  `transcript-parser.ts`, `transcript-turns.ts`. The parser is the only one: the web viewer,
  the MCP transcript tools and the ingest jobs all use it, and it recognises every agent by
  the shape of the record. A turn's index is `transcript_index.message_idx`, so changing how
  many lines a record parses into needs a re-index.
- **Transcript storage read**: `src/s3.ts` (`getS3Client`, `streamTranscript`). The S3
  config is an argument, not read from the environment.
- **Price source seam** (`src/price-source.ts`): `setPriceSource` / the price-table
  reader. The host registers its implementation: web uses its own client, `apps/mcp`
  uses the ingest price-table endpoint.

It depends on `@ai-agents-observability/db` (client, `withInteractiveOnly`, types) and
`@ai-agents-observability/schemas`, plus `@aws-sdk/client-s3` for `s3.ts`. It must
**not** depend on `access` or `actions`.

## The `configureQueries` seam

```ts
configureQueries({
  databaseUrl: string | (() => string),   // lazy provider allowed
  client?: { max, statementTimeoutMs },   // pool options; omitted = driver defaults
});
```

- Idempotent. The first call wins; later calls are no-ops.
- Lazy. The client is built on first `getPrisma()`/`getAllRunsPrisma()`, never at import,
  so route modules and tests import without a database URL.
- Web's `apps/web/src/lib/prisma.ts` is a delegating shim: it imports
  `./queries-config` (which supplies the URL from web's config) and re-exports the
  accessors from `@ai-agents-observability/queries/db`. `apps/mcp/src/index.ts` calls
  `configureQueries` with `MCP_DB_POOL_MAX` and `MCP_DB_STATEMENT_TIMEOUT_MS`.
- The cache lives on `globalThis` under `_prismaGuarded` and `_prismaAllRuns`. Do not
  use `_prisma`: `packages/db` publishes an unguarded singleton under that key, and
  sharing it once let `getPrisma()` hand back an unguarded client.

## The `run_kind` guard

Sessions and events carry `run_kind` (`INTERACTIVE` | `CI` | `EVAL`).

- `getPrisma()` returns `withInteractiveOnly(base())`: session reads are scoped to
  `INTERACTIVE` by a client extension, so a query cannot include CI or eval runs by
  forgetting a filter.
- `getAllRunsPrisma(reason)` is the same pool, unguarded. `reason` is required and
  unused at runtime, so the exemption is visible in a diff. Legitimate uses are
  per-session drill-downs, facet counts over one person's own data, and fleet inventory.
- Raw SQL names the filtered views (`interactive_sessions`, `interactive_events`) or
  carries `run-kind-exempt: <why>`.

Enforced by `test/run-kind-coverage.test.ts`, which scans `apps/web/src/lib`,
`apps/web/src/app`, `packages/queries/src` and `apps/mcp/src` as one union:

- aggregate thresholds over the union, and every existing root must contribute a file,
  so files can move between roots without the test going vacuous;
- base-table `FROM`/`JOIN` without `run-kind-exempt:` fails;
- `getAllRunsPrisma(` without a reason fails (the accessor file is skipped for this);
- `test/run-kind-baseline.json` is a **ratchet**: listed offenders may only shrink. Adding
  a file to it fails; a listed file that becomes clean must be removed.

`test/no-actions-import.test.ts` fails if anything under `src/` imports
`@ai-agents-observability/actions`.

## Closure and wiring

`bun run check` includes `scripts/check-package-closure.ts`: every relative import must
resolve inside `src/`, and `@/`, `next/*`, `react` imports are refused.
`scripts/check-workspace-wiring.ts` refuses `Bun.`/`bun:` in this package. Moved modules
must move with their dependencies, or the gate fails.

Subpath exports (`"./*": "./src/*.ts"`) let callers import one module, for example
`@ai-agents-observability/queries/scores`, so parallel changes do not contend on an
index file.

## Working here

- Add a query as a named function in the appropriate `*-queries.ts` module, taking the
  client as an argument or using `getPrisma()`. Do not take a user list as input when a
  visibility helper (`resolveTeamVisibility`, `orgVisibleUserIds`) exists for the purpose.
- Pages do not write Prisma inline; `page-queries/` holds the named reads.
- Definitions two workspaces must agree on belong in `packages/schemas`, not here, when
  the seed or the schemas package also needs them.
- Tests: `vitest` in `src/*.test.ts` and `test/`. DB-backed tests set the client with
  `setQueriesDbForTesting`.
