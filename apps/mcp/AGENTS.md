# apps/mcp — agent notes

> `CLAUDE.md` here is a symlink to this file. Edit `AGENTS.md`.
>
> **Root rules still apply.** Claude Code concatenates this file with the repo-root
> [`AGENTS.md`](../../AGENTS.md); some other agents load only the *nearest* file.
> The invariants most expensive to lose are restated here for that case:
> - No `createClient(` or `new PrismaClient` outside `packages/db` and the
>   `packages/queries` accessors; the one client is wired in `src/index.ts`. No
>   `process.env` outside `src/config.ts`. Every free-text output field is
>   `untrusted()` and the pipeline fences it in both the text block and
>   `structuredContent`.
> - Audit is fail-closed: an "A" read returns `audit_unavailable` with no data if its
>   row cannot be written, and every write audits in its own transaction. Tier-2 writes
>   need a web approval; **never** elicitation. The inbound bearer is never forwarded.
> - One replica only (sessions are in memory; helm uses `Recreate`). Hook-token
>   minting is never exposed as a tool. Every base-table read goes through the
>   `queries` accessors so the `run_kind` guard applies (see `packages/queries/AGENTS.md`).

The MCP server and OAuth 2.1 authorization server. Bun + Hono on `Bun.serve` (default
`:5000`). It is both the resource server (`/mcp`) and the authorization server
(`/oauth/*`); consent and step-up approval UI live in `apps/web` on its own hostname.
Design rationale and the threat model: [`docs/mcp/DESIGN.md`](../../docs/mcp/DESIGN.md).
Operator guide: [`docs/deploy/mcp.md`](../../docs/deploy/mcp.md). User guide:
[`docs/mcp/README.md`](../../docs/mcp/README.md).

## Routes

Mounted in `src/app.ts`; the two sub-apps own absolute paths, so they mount at the root.

| Path | Owner | Notes |
|---|---|---|
| `GET /health` | `app.ts` | Public, no DB, build metadata. Liveness. |
| `GET /readyz` | `server/readyz.ts` | Postgres + S3 `HeadBucket`, 3 s probe timeout. Internal only; not in the public ingress allowlist. |
| `GET /.well-known/oauth-protected-resource/mcp` | `oauth/metadata.ts` | RFC 9728. Path-suffixed form only (see below). |
| `GET /.well-known/oauth-authorization-server` | `oauth/metadata.ts` | RFC 8414. |
| `GET /.well-known/jwks.json` | `oauth/jwks.ts` | Public keys by `kid`; retired keys stay until their tokens expire. |
| `POST /oauth/register` | `oauth/register.ts` | RFC 7591, public clients only. |
| `GET /oauth/authorize` | `oauth/authorize.ts` | Validates, stores a request row, redirects the browser to `WEB_PUBLIC_URL/oauth/consent`. |
| `POST /oauth/token` | `oauth/token.ts` | `authorization_code` and `refresh_token` only. |
| `POST /oauth/revoke` | `oauth/revoke.ts` | RFC 7009; always 200. |
| `POST`/`GET`/`DELETE` `/mcp` (+ `OPTIONS`) | `server/mcp-server.ts`, `server/index.ts` | Streamable HTTP via the official SDK transport. Bearer-protected. |

All `/oauth/*` responses are `Cache-Control: no-store`. Unhandled errors are logged
without request bodies or query strings (they carry codes and verifiers) and answered
with an opaque RFC 6749 `server_error`. The consent and approval pages are served by
`apps/web`, which applies the full global CSP plus `frame-ancestors 'none'` to them
(`apps/web/src/lib/security-headers.ts`).

## OAuth endpoints and metadata

- **Metadata** is built from `MCP_PUBLIC_URL`. Issuer is `MCP_PUBLIC_URL`; the canonical
  resource is `${MCP_PUBLIC_URL}/mcp`. Clients compare these byte-for-byte, so the
  config refuses a trailing slash.
- Protected-resource metadata is served **only** at `/.well-known/oauth-protected-resource/mcp`.
  RFC 9728 requires `resource` to match the URL it was derived from, so a root-form
  document would be rejected by strict clients.
- Authorization-server metadata advertises `response_types: ["code"]`,
  `grant_types: ["authorization_code","refresh_token"]`, `code_challenge_methods: ["S256"]`,
  `token_endpoint_auth_methods: ["none"]`, `authorization_response_iss_parameter_supported: true`,
  and `client_id_metadata_document_supported: false`.
- **Public PKCE clients only.** No client secrets exist. Client ID Metadata Documents
  are not supported in v1.
- **Redirect URIs**: `https://` (no fragment, no userinfo); loopback
  `http://127.0.0.1:<port>/…`, `http://[::1]:<port>/…` and `http://localhost:<port>/…` (port
  ignored at authorize time but required for `localhost`, path exact, no match across hosts); custom schemes registered exactly, either reverse-DNS private-use
  schemes (lowercase, at least one dot) or one of three closed editor schemes (`cursor`,
  `vscode`, `vscode-insiders`). `*.localhost` and `https://localhost` are rejected. Matcher:
  `packages/oauth/src/redirect.ts`. The consent screen shows the host for `https` and
  loopback destinations and the full URI for custom schemes.
- **Consent is never skipped.** There is no silent approval on GET. Remembered consent
  (90 days from the explicit grant, never for `https` IP literals) only pre-ticks the
  scopes granted before (nothing for a new client); every authorization needs the POST click (`packages/oauth/src/consent.ts`).
  Operators disable a hostile client in production with
  `docker compose --env-file .env.production -f docker-compose.infra.yml -f docker-compose.prod.yml exec mcp bun dist/disable-client.js <client_id>`
  (`bun run build` and the Dockerfile bundle `scripts/disable-client.ts` to
  `dist/disable-client.js`; `test/scripts/disable-client.test.ts` builds and runs it).
- **Refresh rotation is strict.** A rotated refresh token presented again, at any time,
  revokes the whole family, audits `MCP_TOKEN_REUSE_DETECTED` and answers `invalid_grant`.
  No grace window, no siblings. Clients must persist the new refresh token before using
  it; a retry of a lost refresh response with the same token revokes the family.
  Detection now alerts admins: the `mcp_token_reuse` alert rule (seeded enabled by
  `packages/db/sql/migrations/0005_mcp_token_reuse_rule.sql`, evaluated by ingest from
  `audit_log` only) is in `SECURITY_RULE_TYPES`, so weakening it is tier 2. Likewise `mcp_stepup_denied_burst`
  (`0006_mcp_stepup_denied_burst_rule.sql`, per-user bursts of `MCP_STEPUP_DENIED`).
- **Live families are capped per (user, client) at 10** (`MAX_LIVE_FAMILIES_PER_USER_CLIENT`,
  `packages/oauth/src/tokens.ts`). A mint that would exceed it revokes the least recently
  rotated families first (`family_cap`, one `MCP_TOKEN_REVOKED` row each) in the same
  transaction as the mint. The consent row lock serialises concurrent mints for one pair.

## Token and scope model

Scopes are defined in `packages/schemas/src/mcp/scopes.ts` (tiers in `SCOPE_TIER`).

- **Upper bound only.** Effective permission = token scope **AND** the caller's live
  `OrgRole`/`TeamRole`, re-read on every call and again inside every write transaction.
  `ORG_ADMIN` implies no scope.
- **Tier 1**: `me:read`, `me:write`, `team:read`, `org:read`, `grants:request`,
  `admin:read`, `admin:write`. Ordinary consent, pre-ticked when remembered.
- **Tier 2 (step-up)**: `me:privacy`, `me:destructive`, `team:transcripts`,
  `org:sessions`, `admin:privilege`. Never remembered; access tokens last 10 min; refresh
  families are capped at 8 h absolute (`refreshAbsoluteSeconds`).
- **Session rows need `org:sessions`.** `org_search_sessions` is tier 1 on `org:read`, but
  returns individual rows only to an ORG_ADMIN whose token also holds `org:sessions`;
  anyone else gets unfiltered totals, and a filter is `invalid_input`.
- **Tier is a property of the tool**, not only the scope. A tier-2 tool must require at
  least one tier-2 scope (a consistency test enforces this). `tierFor` can raise a tool
  to tier 2 per input (e.g. security-control alert rules).
- **Tier-2 writes need out-of-band web approval.** `confirm:false` returns a preview and
  an `OAuthConfirmation` row (5 min TTL tier 1, 10 min tier 2) with an `approval_url`
  of `${WEB_PUBLIC_URL}/oauth/approve?c=<id>` (`src/lib/confirm.ts`). The web page
  requires the web session of the same user, shows every diff entry in full (a summary it
  cannot show completely cannot be approved, `approvalView`), and sets
  `approved_at`. It never performs the write. The client then calls again with
  `confirm:true`. A denial in the same page writes `MCP_STEPUP_DENIED` (ids only) in the
  transaction that consumes the row; an approval writes `MCP_STEPUP_APPROVED`.
- **Elicitation is not a control.** A client can answer `elicitation/create` itself.
  Nothing in the authorization path consults elicitation. (URL-mode elicitation as a
  courtesy notice is **not implemented**.)
- **Tier-2 reads** (`team_get_member_session_transcript`, `org_get_session`,
  `org_compare_sessions`, `org_get_session_transcript`, `org_search_transcripts`) have
  no per-call approval. They rely on scope, live role, non-remembered consent, short
  lifetimes, fail-closed audit and fencing.
- `POST /mcp` is budgeted per user (`mcp_rate_protocol_per_min_user`); tool calls have
  their own classes (see Limits).

## Tool pipeline and the registry

`src/tools/registry.ts` exports `defineTool(meta, handler, options)`. `meta` is the
catalogue entry (`ToolMeta` in `packages/schemas/src/mcp/tool-def.ts`); `options` is
`{ preview, beforeImage, resolveFacts, resolveAccess }`:

- `preview` is required for write tools; a write must have a required boolean `confirm`
  input (checked at definition time, along with default-deny of non-`untrusted()`
  strings in the output schema). Definition errors throw at boot.
- Input objects are `z.strictObject` at every level (`tools.test.ts` walks them): an unknown
  argument must fail, not be dropped. `src/server/input-issues.ts` writes the message.
- Error text is fixed, says what to do next, and never repeats a caller's value.
- `resolveAccess` is required when the access rule is `lead`, `lead_strict` or
  `org_session` (target-dependent; uses `packages/access`).
- `resolveFacts` runs before the scope check; absent facts are treated as the dangerous
  answer.

The pipeline wraps every handler, so no tool can skip a step
(`src/server/pipeline.ts`, `prepareToolCall` then `executeCall`):

1. Per-user call budget (`calls` class).
2. Static scopes from the catalogue (no database). Missing scope is HTTP `403` with the
   `insufficient_scope` challenge (not a tool error).
3. Input parse. A parse failure is reported after the role checks.
4. Facts, then `scopesFor` / `tierFor`.
5. Role predicate (org rules here, target rules via `resolveAccess`). Failure is a tool
   error (`forbidden`/`not_found`) inside a normal 200.
6. Admin-bypass scopes when the decision path is `admin_bypass` (for example, individual
   team reads through the ORG_ADMIN bypass also need `org:sessions`).
7. Reads: `before_read` audit rows are awaited before any data is returned. Failure
   returns `audit_unavailable`. `org_search_transcripts` also reserves its call here: a
   call-start `VIEW_TRANSCRIPT` row is written, under the daily-cap count and a per-actor
   advisory lock, before the search runs (see Limits).
8. Writes: one interactive transaction (`timeout 10 s`, `maxWait 5 s`). First
   `assertLiveInTx` (actor row `FOR NO KEY UPDATE`, taken first; for an org admin the admin rows are locked in id order via `lockActiveAdmins`, but only for tools in `ADMIN_SET_TOOLS` (those whose action takes that lock, i.e. `admin_set_org_role`); every other write locks just the actor row; then the token row `FOR SHARE` and its family re-checked; role re-checked). The whole transaction is retried ONCE on 40P01 / 40001 / Prisma P2034 (`withTxRetry`, by the pipeline only: a domain function running on the joined handle never retries, because the joined transaction is already aborted): the confirmation consume and the audit rows are inside it, so a rolled-back attempt leaves the token reusable and no audit row behind,
   then the confirmation consume (single use, bound to user, client, family, tool, args
   hash and session), then the before-image comparison (a mismatch is `conflict`), then
   the handler, then the decision's audit rows. A write that wrote no audit row is rolled
   back.
9. Output parse against the output schema, size cap (100 KiB; transcript pages 64 KiB),
   then fencing: untrusted values become `{ "untrusted": true, "value" }` in
   `structuredContent`, and the text block is wrapped in a per-response random boundary
   with a fixed preface (`src/lib/untrusted.ts`).

Error codes are `McpToolError` (`src/server/errors.ts`); the list is `MCP_TOOL_ERROR_CODES`
in `packages/schemas/src/mcp/tool-def.ts`. Action failures map through
`ACTION_ERROR_TO_TOOL_ERROR`, and the text the model sees comes from `ACTION_ERROR_MESSAGES`,
chosen by the code alone. A domain function's own message is never relayed, because it can
echo caller-supplied text (an email address, an agent name). Tool messages are fixed text
written by our code.

### Groups

`src/tools/groups.ts` lists `TOOL_GROUPS` as **literal** dynamic imports:
`me/read`, `team`, `org`, `me/write`, `grants`, `admin`. Literal specifiers are
deliberate: `bun build` bundles them, and a computed specifier would silently drop the
group from `dist/`. Each group's `index.ts` exports `tools: readonly RegisteredTool[]`.
Current surface is 63 tools (`test/security/__snapshots__/tool-surface.txt`): `me` 23,
`team` 11, `org` 10, `admin` 17, `grants` 2.

## How to add a tool

1. **Catalogue first.** Add a `ToolMeta` entry under `packages/schemas/src/mcp/tools/`
   (`me.ts`, `team.ts`, `org.ts`, `grants.ts`, `admin.ts`): name `<area>_<verb>_<noun>`,
   scopes, tier, access rule, kind, audit mode, rate class, annotations, and an output
   schema where every string is `untrusted()`, an enum, an id, a number or a date.
   The input schema is one plain object: a union at its root (`oneOf`, `anyOf`, `allOf`)
   makes model APIs refuse the whole tool list. Check pairings in `superRefine` and say them
   in the field descriptions (`catalogue-contract.test.ts` checks what is published).
2. **Handler.** Implement it with `defineTool` in the group directory (for example
   `src/tools/me/write/…`). Handlers import only the high-level functions in
   `packages/queries`, `packages/actions` or `packages/access`, never a base table.
3. **Group.** Export it from the group's `index.ts` `tools` array. If the tool belongs in a
   new group, add a literal import line to `TOOL_GROUPS` in `src/tools/groups.ts`.
4. **Manifest and snapshots.** Update `packages/schemas/src/mcp/capability-manifest.ts`
   if a web capability maps to the tool (the test fails on any `'use server'` export or
   `api/**/route.ts` handler without an entry). Update the snapshots in
   `test/security/__snapshots__/` (`tool-surface.txt`, `scopes.txt`,
   `capability-manifest.txt`) and add a row to the expectation table in
   `test/security/authz-matrix.test.ts`. Review the snapshot diff; a changed row is a
   security review item.
5. **Tests.** A handler test under `test/tools/`, plus the step-up case in
   `stepup-matrix.test.ts` if the tool is a write.

## Invariants, in detail

- **Database access.** One guarded client (`getPrisma()`) and an unguarded one
  (`getAllRunsPrisma(reason)`, reason mandatory) come from `packages/queries/src/db.ts`,
  configured once in `src/index.ts`. `run-kind-exempt:` comments document any unguarded
  read. No handler builds its own client.
- **Identity.** The user id comes only from the verified token. No tool takes a
  `user_id` for "me" scoping. Visible-user sets come from `resolveTeamVisibility` and
  `orgVisibleUserIds`, never from arguments.
- **No token passthrough.** Tokens are minted for one resource (`aud`). Verification
  checks `iss`, `aud`, `typ`, `kind`, `kid` and `exp` (30 s skew), then one query for
  `jti` revocation, family revocation, user deactivation and current role. Web's
  `cc_access`, `HOOK` and `REFRESH` credentials are rejected.
- **Dedicated keys.** The MCP signing key is separate from web's and is held only here.
  The cursor HMAC is an HKDF-derived purpose key from `MCP_HMAC_KEY`.

## Sessions and transport

- Stateful Streamable HTTP with `Mcp-Session-Id`. Sessions are bound to
  `(sub, client_id, family)`. A binding mismatch returns 404 for **that request only**,
  identical to an unknown id, and leaves the session intact.
- Idle sessions are evicted after 30 min (`SESSION_IDLE_MS`). `SessionStore` is closed on
  SIGTERM.
- Pinned protocol revisions: `2025-11-25`, `2025-06-18`. Unsupported
  `MCP-Protocol-Version` is 400. JSON-RPC batches are rejected (one HTTP request is
  exactly one message, which is what lets a scope failure be a single 403).
- Request body limit 1 MiB. `Origin` is checked against `MCP_ALLOWED_ORIGINS` and
  `MCP_PUBLIC_URL`; non-browser clients send no `Origin` and are unaffected.
- **One replica.** A restart drops in-memory sessions; clients get 404 and must
  re-`initialize`. Confirmations and approvals live in the database, so a pending
  tier-2 approval survives a restart.

## Limits and performance

- Rate limiter: in-process token bucket (`src/lib/rate-limit.ts`), bounded map, keyed so
  one party cannot spend another's budget. Per-process only, so it resets on restart (accepted for the single replica; reasoning and revisit triggers in `docs/deploy/mcp.md`); a
  Postgres-backed implementation can slot in behind the `RateLimiter` interface.
- **Durable caps are the exception, and they count audit rows, not memory.** Two limits
  survive a restart and hold exactly under concurrency:
  - `org_search_transcripts`: 200 distinct calls per actor per rolling 24 h (`DAILY_CAP` in
    `src/tools/org/sessions.ts`). The count is `countDistinctToolCalls`
    (`packages/queries/src/audit-queries.ts`) over `VIEW_TRANSCRIPT` rows keyed by the
    SERVER-MINTED request id, read under a per-actor `pg_advisory_xact_lock` in the same
    transaction that writes the call-start row. A call that fails still counts. An unreadable
    count refuses the call.
  - `me_update_profile` display name: 5 changes per rolling 24 h (`PROFILE_CHANGES_PER_DAY` in
    `packages/actions/src/profile.ts`), counted from `PROFILE_UPDATED` rows whose context is
    the MCP channel (web edits do not consume it). Counted after the actor-row lock.
- **Request ids are server-minted** for every request (`src/lib/request-meta.ts`). A caller's
  `X-Request-Id` is never stored in audit rows, used for dedupe or counted. It is kept only as
  `client_request_id` in logs, and only when it matches `[A-Za-z0-9._-]{8,64}`.
- Client IP uses `TRUSTED_PROXY_COUNT` (required, no default). `X-Real-IP` is never read. IPv6 clients are keyed by /64 (IPv4-mapped addresses by their IPv4), and the enclosing /48 has a ceiling of `MCP_RATE_IPV6_PREFIX_CEILING_MULTIPLIER` (default 8) times the per-/64 budget. Use `consumeIp`/`peekIp`/`chargeIp` for per-IP limits, never a bare `limiter.consume` on the IP key: they check both buckets before spending either, so a /64 over its own budget never drains the ceiling. The (client, IP) token keys (`token:client:<client>:` request budget, `token:fail:<client>:` failure budget) go through the same helpers with a client-scoped prefix, so each also has a per-(client, /48) ceiling; only per-user keys stay single-bucket. Embedded-IPv4 forms (`::ffff:`, `::ffff:0:` SIIT, `64:ff9b::/96` NAT64, `::a.b.c.d`, Teredo) are keyed by the embedded IPv4 address. Anything that is not a valid IP keys to the single shared `unknown` bucket (deliberate: callers cannot mint keys; `clientIp` validates first, so it only appears when no address is derivable). The derivation itself is `resolveClientIp` in `packages/access`, shared with `apps/web` (Nth `X-Forwarded-For` entry from the right; peer for 0 or an unusable header; never `X-Real-IP`); do not re-implement it per app. Effective /48 budgets at multiplier 8: register 80/h, authorize 480/min, token 240/min/IP and 80/min per client, token failures 160/15 min per client and 1600/15 min per IP, unauthenticated `/mcp` 480/min. Eight /64s can exhaust a /48 ceiling and lock the other /64s of it out for the window. A count that does not match the `X-Forwarded-For` length logs `TRUSTED_PROXY_COUNT may be misconfigured` (OAuth routes only; at most once every 15 minutes per condition, no addresses); derivation is unchanged.
- Defaults (all env-overridable, see `src/config.ts`): OAuth register 10/h/IP; authorize
  60/min/IP; token 30/min/IP and 10/min/client, failures 20/15 min per (IP, client_id) plus a
  200/15 min per-IP ceiling (`MCP_RATE_TOKEN_FAILURES_PER_15MIN[_IP]`; NAT friendly); unauthenticated `/mcp` 60/min/IP (failed auths only); tool calls
  120/min/user; expensive tools 20/min/user; writes 30/min/user; transcript bytes
  5 MiB/10 min/user; protocol 600/min/user; initialize 20/min/user.
- DB: pool `MCP_DB_POOL_MAX` (default 10). `statement_timeout` defaults to 15 s
  (`MCP_DB_STATEMENT_TIMEOUT_MS`) and is set as a pool connection option, not `SET LOCAL`.
  Interactive write transactions use 10 s / 5 s wait.
- GC runs hourly (`src/gc.ts`, first run after 60 s, under an advisory lock): expired
  requests, codes and confirmations, old token rows, idle clients. Each step has its own
  `try`, so a failing token step never stops idle-client cleanup. Token rows are deleted
  per row 7 days after their own `expires_at` (the family deadline is stored on every row
  as `absolute_expires_at`), so a batch costs O(rows deleted).
- Logs: pino with a `redact` list covering `authorization`, `cookie`, `code`,
  `code_verifier`, `refresh_token`, `access_token`, `confirm_token`. Request logs
  (`mcp.request`) carry `request_id`, `client_id`, `user_id`, `rpc_method`, `tool`,
  `status`, `duration_ms`, never bodies or arguments.

## Environment

Declared in `src/config.ts`, the only `process.env` reader. Missing or malformed required
values fail at boot. Production requires `MCP_PUBLIC_URL` to be `https://`.

Required: `DATABASE_URL`, `INGEST_URL`, `MCP_PUBLIC_URL`, `WEB_PUBLIC_URL`,
`MCP_JWT_ED25519_PRIVATE_KEY`, `MCP_JWT_ED25519_PUBLIC_KEY`, `MCP_HMAC_KEY` (32+ chars),
`S3_ENDPOINT`, `S3_BUCKET`, `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY`,
`TRUSTED_PROXY_COUNT`.

Optional: `MCP_JWT_RETIRED_PUBLIC_KEYS` (JSON `[{kid,pem}]`), `GITHUB_ALLOWED_ORG`
(caps refresh families at 30 days), `MCP_ALLOWED_ORIGINS`, `MCP_DB_POOL_MAX`,
`MCP_DB_STATEMENT_TIMEOUT_MS`, `S3_REGION` (`us-east-1`), `S3_FORCE_PATH_STYLE`
(`true`), `PORT` (`5000`), `LOG_LEVEL` (`info`), `NODE_ENV`, `GIT_SHA`/`COMMIT_SHA`, and
the `MCP_RATE_*` knobs.

## Tests

Vitest; `bun run --cwd apps/mcp test`.

- `test/oauth/`: metadata, register and authorize, token and revoke, the `oauthRoutes`
  seam, rate limiter and GC.
- `test/server/`: HTTP and origin checks, bearer auth, pipeline and scope challenge,
  registry definition errors, the SDK client over the real wire format, step-up, units
  (cursor codec, untrusted helpers).
- `test/tools/`: per-area handler tests (`me-read`, `me-write`, `team`, `org`, `grants`,
  `admin`) and their helpers. `transcript-cap.db.test.ts` runs the durable transcript-search
  cap against real Postgres.
- `test/security/`: the suites that gate the surface. `authz-matrix` (every tool x every
  principal profile), `catalogue-contract` (catalogue and registry agree), `injection`
  (default-deny typing, fencing), `limits-cursors-logs`, `oauth-flow` (DCR to revoke, in
  process), `protocol`, `stepup-matrix` (every tier-2 write needs approval), plus the
  snapshots under `__snapshots__/`.
- `test/health.test.ts`, `test/config.test.ts`, `test/price-source.test.ts`.
