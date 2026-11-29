# Final release-gate review: `apps/mcp` + extracted packages

Branch `claude/affectionate-brahmagupta-zu2r1k` at `3262340`, read-only. Inputs: `docs/mcp/DESIGN.md` and the five prior reviews (`REVIEW-{design,access,oauth,tools,db}.md`). For every blocker and major in those reviews I re-checked the current code, and did not rely on the fix commits' claims (`b666a68`, `f030855`, `5da3cca`, `ecbf270`, `34840de`, `3262340`).

## What was executed

I ran a throwaway **PostgreSQL 16** cluster on 127.0.0.1:55433 with `fsync=off`. TimescaleDB is not installed, so only the Prisma layer was applied. The cluster has been torn down. PoC scripts are in the session scratchpad (`final/race-evict.ts`), not in the repo.

| # | Experiment | Result |
|---|---|---|
| X1 | `prisma migrate deploy` on a fresh DB (4 directories) | Applies |
| X2 | DB-gated suites `packages/oauth test:db`, `packages/actions test:db`, `apps/mcp test:db` | 11/11, 4/4 and 2/2 pass |
| X3 | `gcTokensBatch` on 2 M expired rows kept alive by 2 000 live families (`EXPLAIN ANALYZE`) | 0.86 s per batch. Seq scan plus hash anti-join over **every** expired-but-retained row. Cost grows linearly (N1) |
| X4 | Upgraded DB at `20261129`. One session holds `ROW EXCLUSIVE` on `oauth_tokens` for 40 s, then the real `prisma migrate deploy` applies `20261130000000_oauth_fk_indexes` | The deploy **waited 39 s** and did not fail after the 10 s `lock_timeout`. The server log shows `WARNING: SET LOCAL can only be used in transaction blocks` (N3) |
| X5 | A probe migration (`CREATE TABLE probe_a; SELECT 1/0;`) run through `prisma migrate deploy` | P3018, and **`probe_a` stays behind**: Prisma 7 does not run a migration directory as one transaction (N3) |
| X6 | Refresh race, real `packages/oauth`. The victim rotates R1. The attacker replays R1 within 30 s, gets a sibling, and uses its access token first. The victim then refreshes | Victim A2 → 401. Victim R2 → `invalid_grant` (no family revoke). The attacker's branch keeps rotating. Audit has only `MCP_TOKEN_REFRESH_RACE` (N2) |

Everything else in this report was established by reading the code.

---

## 1. Status of every blocker and major from the five prior reviews

Legend: **FIXED**, **PARTIAL**, **NOT FIXED**, **WRONG-FIX** (the fix introduces its own problem; see section 2).

### REVIEW-design

| Finding | Status | Evidence |
|---|---|---|
| F1 (blocker) OAuth DDL in layer 2 | FIXED | The DDL sits in new Prisma directories `20261128…`, `20261129…` and `20261130…`. No `0005_*.sql` exists. The `migrate diff` test is in `packages/db/test/oauth-migration.test.ts`. |
| F4 (major) remembered consent silently approves unverifiable clients | FIXED | `packages/oauth/src/consent.ts:80-96` pre-ticks only. Approval needs the POST + nonce (`apps/web/src/app/oauth/consent/decision/route.ts`). `localhost` is rejected (`redirect.ts`). |
| F5 (major) `sanitizeNext` open redirect | FIXED | `apps/web/src/lib/session-cookie.ts:29-69`: backslash, encoded and control-character checks, then a same-origin parse. A pathname starting with `//` is refused and the normalised form is returned. |
| F6 (major) no refresh grace window | FIXED, but see N2 | `packages/oauth/src/tokens.ts:463-516` (race path). |
| F7 (major) elicitation treated as proof of a human | FIXED | No elicitation code. Tier 2 needs the web approval (`apps/mcp/src/lib/confirm.ts:124-204`, `apps/web/src/app/oauth/approve`). |
| F8 (major) TOCTOU between role check and write | FIXED | `apps/mcp/src/auth/live.ts:42-94` is called first inside the write tx (`pipeline.ts:777`). `resolveAccess` is re-run in the tx (`pipeline.ts:790-812`). Domain functions take an actor id only. |
| F15 (blocker) admin makes self team LEAD | FIXED | `packages/actions/src/roles.ts:262-283` refuses self team-role changes on both channels. `admin_set_team_role` is tier 2 (`packages/schemas/src/mcp/tools/admin.ts`, ~line 336). |
| F16 (major) demote every admin; racy last-admin guard | FIXED | The MCP policy forbids admin targets and promotion (`roles.ts:176-189`, `pipeline.ts:169-179`). The guard runs over `lockActiveAdmins` (`roles.ts:151-156, 208-238`). |
| F17 (major) `team:read` gives admins individual detail | FIXED | Pipeline step 6 requires the admin-bypass scopes (`pipeline.ts:794-806` for writes; the read path in `prepareToolCall`). |
| F18 (major) tier-1 writes switch security controls off | FIXED | `packages/actions/src/alerts.ts:102-122`, `jobs.ts:44-73`, catalogue `SENSITIVE_JOBS` includes `evaluate-alerts`. `assertTierHeld` is called in every alert, channel and job handler. |
| F19 (major) fencing as a list | FIXED (with a minor residual) | Default-deny typing and per-value marking. `labelString` still accepts free prose and `isoDateTime` is unconstrained (`packages/schemas/src/mcp/untrusted.ts:50-62`); see m6. |
| F20 (major) `me_update_email` | FIXED | Not in `test/security/__snapshots__/tool-surface.txt` (63 tools). |
| F21 (major) replayable confirm tokens | FIXED | DB rows, single-use conditional UPDATE, bound to the before-image (`confirm.ts:179-200`). |
| F24 (major) run-kind coverage drift | FIXED (not re-audited in depth) | The scanner covers `packages/queries` and `apps/mcp`. Comments are present. |
| F25 (major) leaf set and price-client | FIXED | `PriceSource` is injected (`apps/mcp/src/index.ts:30`). |
| F26 (major) packaging and build wiring | FIXED | Each of the 5 Dockerfiles copies all 5 new `package.json` files. `next.config.ts:64-` lists `transpilePackages`. No `Bun.` appears in `packages/{access,actions,oauth,queries}/src`. |
| F27 (major) work-breakdown collisions | N/A | Process only. |

### REVIEW-access

| Finding | Status | Evidence |
|---|---|---|
| F1 (major) admin writes skip the live lock | FIXED | `packages/actions/src/live-admin.ts:110-155`: `adminWrite` calls `lockActor` (`FOR NO KEY UPDATE`) first. |
| F2 (minor, pre-release) self-approval audited as `GRANT_REQUESTED` | FIXED | `GRANT_DENIED` comes from a new directory (`20261129…`), and `grants.ts:111-125` uses it. |
| F3 (minor) `setOrgRole` deadlock | FIXED | `FOR NO KEY UPDATE` (`roles.ts:151-156`). |

### REVIEW-oauth

| Finding | Status | Evidence |
|---|---|---|
| MAJOR-1 spoofable `X-Forwarded-For` | FIXED | `docker-compose.prod.yml:110-133` no longer pins `TRUSTED_PROXY_COUNT` and binds the port to `${MCP_BIND:-127.0.0.1}`. Config requires it (`apps/mcp/src/config.ts:111-113`). Helm requires it (`templates/mcp.yaml:71`). New side effect: m2. |
| MAJOR-2 a stolen refresh token forks an undetected branch | **WRONG-FIX / PARTIAL** | First-use-wins exists (`tokens.ts:180-239`), and the sibling cap is taken after the lock (`:487-499`). But whichever side uses its token first wins, and a loser replayed within 30 s is a silent `fail` (`:411-424`). An attacker who wins first use **evicts the victim and keeps the family** (X6, N2). The requested "alert on repeated races" was **not implemented**: `MCP_TOKEN_REFRESH_RACE` and `MCP_TOKEN_REUSE_DETECTED` are audit rows only, and nothing in `apps/ingest/src/jobs/evaluate-alerts.ts` reads them. |
| MAJOR-3 remembered consent is a state-changing GET | FIXED | There is no silent approval (`consent.ts:1-8, 80-96`). The consent expires after 90 d (`:22, 44`). `https` IP literals are excluded (`:61-71`). A family revoke also revokes the consent when it was the last live family (`revocation.ts:130-150`). |

### REVIEW-tools

| Finding | Status | Evidence |
|---|---|---|
| F1 (major) dedupe drops `VIEW_SESSION` rows | FIXED | `apps/mcp/src/server/pipeline.ts:135-167`: the key carries session, user, team, tool and access path. A justification is never deduped. |
| F2 (major) alerting off at tier 1 | FIXED | `evaluate-alerts` is tier 2 for every change and run (`jobs.ts:61-64`). Every channel mutation, and acknowledging a security or unknown-rule event, is tier 2 (`alerts.ts:102-122`). |
| F3 (major) approval page cannot tell sinks apart | FIXED | `apps/mcp/src/tools/admin/shared.ts` (~line 83 onward) shows the Slack `T…/B…` ids. Tests: `review-fixes.test.ts:60-62`, `admin.test.ts:758-770`. |

### REVIEW-db

| Finding | Status | Evidence |
|---|---|---|
| B1 (blocker) GC wedges | PARTIAL | `client_id` indexes added (`20261130…`). Set-based token delete. One short advisory-locked transaction per batch (`packages/oauth/src/gc.ts:104-115, 223-260`). Residual and regression: N1. |
| B2 (blocker) lock-upgrade deadlocks | FIXED | `lockActor` uses `NO KEY UPDATE` (`roles.ts:52-65`). `assertLiveInTx` takes the ordered admin-set lock for admins (`live.ts:50-73`). `withTxRetry` (`roles.ts:94-103`, `pipeline.ts:771`). The DB tests pass (X2). Residual: m4. |
| M1 (major) exchange races consent revoke | FIXED | Consent row `FOR SHARE` (`tokens.ts:248-271`). Consents are revoked before tokens (`revocation.ts:46-52`, `consent.ts:143-160`). |
| M2 (major) live re-check not locked | FIXED | Token row `FOR SHARE` (`live.ts:76-92`). Test at `apps/mcp/test/auth/live.db.test.ts:128-158`. |
| M3 (major) GC all-or-nothing | PARTIAL | Each batch is its own transaction, and in-flight requests are skipped (`gc.ts:122-144`). But one failing batch still throws out of `runGcWithLock`, so later steps (idle clients) never run (N1). |
| M4 (major) applied directories editable | FIXED | `packages/db/test/migration-checksums.test.ts` and `fixtures/migration-checksums.json` (I verified all 4 hashes). |
| M5 (major) migration locks with no `lock_timeout`; P3009 | **WRONG-FIX / PARTIAL** | The runbook was added (`docs/deploy/mcp.md:180-197`, `release-process.md:11`). But the `SET LOCAL lock_timeout` in `20261130…/migration.sql:18-19` **has no effect under `prisma migrate deploy`** (X4). The docs' claim that "each directory is one transaction" is false (X5). The DB test proving "fails fast" runs the SQL through `$executeRawUnsafe`, not the runner (`packages/db/test/oauth-migration.test.ts:353-379`). See N3. |

---

## 2. New findings (fix regressions and interactions)

### N1 (major): retaining every row of a live family re-creates the B1 GC failure, and an authenticated member can drive it

**Evidence**

- MINOR-1's fix derives a family's absolute deadline from its first row (`tokens.ts:450-462`).
- So `gcTokensBatch` must keep every expired row of a family with any live row (`gc.ts:98-115`).
- Each batch is `SELECT … WHERE expires_at < cutoff AND NOT EXISTS(live row in family) LIMIT 1000`. The rows that are expired but retained are scanned again on every batch and every pass. X3 measured 0.86 s per batch at 2 M such rows, as a seq scan plus hash anti-join, growing linearly.
- A 90-day family that rotates every 10 minutes accumulates thousands of rows. A member can also refresh deliberately: 10/min/client and 30/min/IP, each refresh adding 2 retained rows.
- Past roughly 30 M rows, one batch exceeds the 15 s `statement_timeout` / `GC_TX_TIMEOUT_MS`.
- `runGcWithLock` has no per-step `try`, and `STEPS` puts `tokens` before `clients` (`gc.ts:206-258`). Once the token step fails, the idle-client step never runs again. That is exactly the unauthenticated-DCR growth path B1 was about. `oauth_tokens` itself also grows without bound for 90 days per family.

**Fix**

1. Persist `absolute_expires_at` (and the family's starting scope tier) on each row at mint, in a new migration. Delete expired rows individually, except a family anchor row if you keep one.
2. Make the batch keyset-paginated on `(expires_at, id)` so it never re-scans rows it skipped.
3. Wrap each step in its own `try`, and continue to the next step.
4. Add a DB test with a few million retained rows.

### N2 (major): first-use-wins lets the party that uses its token first evict the other, and the victim's refusal is silent

**Evidence**

- X6 drives the real `refreshTokens` and `markAccessFirstUse` functions.
- When the attacker uses the sibling's access token first, `pruneRaceSiblings` revokes the victim's R2/A2 as `race_loser`.
- The victim's client reacts to the 401 by refreshing with R2 within 30 s. `tokens.ts:411-424` treats a `race_loser` inside the window as a benign `fail`, so the family is not revoked.
- Real clients then discard the credential and re-authorize. The attacker's branch lives until the family's absolute deadline (90 d, or 30 d with `GITHUB_ALLOWED_ORG`).
- Nothing alerts. The Connections page shows one live family, and it is the attacker's.

**Exploit:** a refresh token exfiltrated from a shared credential file, replayed within 30 s of a legitimate rotation (proactive refreshers make this common) and used immediately, keeps persistent access while the real user is silently logged out.

**Fix (pick one, then test)**

- (a) Any presentation of a `race_loser` refresh token, and any `verifyAccessToken` hit on a `race_loser` access row, is reuse and revokes the family. This accepts an occasional re-consent for honest multi-process clients.
- (b) Keep the window, but mark the family `raced`, audit at warn, raise an alert-engine rule on `MCP_TOKEN_REFRESH_RACE`, and show "this connection was refreshed from two places" in Connections with a one-click revoke.

Option (b) is the minimum, because MAJOR-2 explicitly asked for the alert.

### N3 (major, release-ops): `SET LOCAL lock_timeout` is a no-op under the real runner, and the "one transaction per directory" claim is false

**Evidence**

- X4: the deploy waited the full 39 s behind a writer, with Postgres warning that `SET LOCAL` is outside a transaction block.
- X5: Prisma 7 runs the statements of a directory outside one transaction, so a failure mid-file leaves earlier objects behind.
- `packages/db/AGENTS.md:126-130`, `docs/deploy/mcp.md:186-193` and the header comments of `20261128…`/`20261130…` all assert the opposite.
- The test that "proves" fail-fast feeds the file to `$executeRawUnsafe`, which is one multi-statement simple query and therefore an implicit transaction (`oauth-migration.test.ts:376-378`).

**Impact today:** limited. Every statement in the three directories is idempotent (`IF NOT EXISTS`, guarded `DO` blocks), so a `resolve --rolled-back` and a re-run converge. The runbook says to stop writers first. But operators are told that later upgrades "fail fast and can simply be re-run", and the next migration author will copy a pattern that does nothing.

**Fix**

- Use session-level `SET lock_timeout = '10s';` (the deploy uses its own connection). Alternatively, set `PGOPTIONS='-c lock_timeout=10s'` in `infra/migrations-runner/run.ts`.
- Correct the three docs and the migration comments.
- Change test (e) to run the real `prisma migrate deploy`.
- Add an AGENTS rule: every statement must be idempotent, because directories are not atomic.

### N4 (major, ops): the documented client kill switch does not exist in the production image

**Evidence**

- `docs/deploy/mcp.md:203-206` and `apps/mcp/AGENTS.md` say to run `bun apps/mcp/scripts/disable-client.ts <client_id>` inside the `mcp` container.
- `apps/mcp/Dockerfile` (production stage) copies only `dist/` (the bundled `src/index.ts`). There is no `scripts/` directory, no `node_modules` and no source.

**Impact:** during an incident, the operator's only tool against a hostile DCR client (MINOR-8) fails. The fallback is hand-written SQL, and it must revoke consents and tokens too.

**Fix:**

- Either `bun build` the script into `dist/disable-client.js` and copy it, or expose an admin-only web action.
- Add a smoke test that the documented command resolves in the image.

### N5 (minor): per-IP-only token failure budget enables a NAT-wide lockout

- `apps/mcp/src/oauth/token.ts:72` keys `token:fail` on the IP alone. That fixes the targeted spoof (MAJOR-1) but changes who shares a bucket.
- Behind a corporate NAT, any one user or broken client that sends 20 bad token requests in 15 minutes blocks refresh for every developer on that egress IP. Ordinary `invalid_grant` refusals from many developers also count.
- The same NAT effect applies to `register` at 10/h/IP during onboarding.

**Fix:** key failures per `(ip, client_id)` **and** keep a higher per-IP ceiling (for example 200/15 min). Make the defaults NAT-friendly and document the knobs.

### N6 (minor): nested `inTransaction`/`withTxRetry` inside the MCP joined transaction defeats the outer retry

- `joinTransaction` (`pipeline.ts:369-405`) turns a domain `$transaction` into a call inside the outer transaction. Domain functions still wrap that call in `withTxRetry` (`roles.ts:106-115`, `live-admin.ts:137-155`).
- On a `40P01` inside the shared transaction, the inner retry re-runs on an aborted transaction. That gives `25P02`, which is not retryable, so the outer `withTxRetry` (`pipeline.ts:771`) never retries and the call surfaces as `internal`.
- There is no data-integrity impact: everything rolls back, and the confirmation stays unconsumed.
- A related semantic hazard: `ActionFailure` thrown inside a joined "inner" transaction no longer rolls back that inner function's earlier writes. Today the only multi-step caller is `admin_approve_grants`, and its kept rows are intentional (`GRANT_DENIED`). The next caller may rely on the rollback.

**Fix:** make `withTxRetry` a no-op when the client is a joined transaction (a marker on the proxy). Document that domain functions must not write before throwing.

### N7 (minor): `assertLiveInTx` serialises every MCP write by any admin against every other admin row

- For an `ORG_ADMIN`, every MCP write, `me_*` writes included, locks **all** active admin rows `FOR NO KEY UPDATE` for the whole transaction (`live.ts:56-61`). That is up to 10 s, and includes the DNS lookups in `validateAlertTarget`.
- Meanwhile every web write by any admin, and every `users` UPDATE of an admin row (the login callback upsert, `lastSeenAt`), waits.
- It is correct, but it is a throughput and latency coupling. A steered admin agent at 30 writes per minute can make every other admin's web saves stall.

**Fix:** take the admin-set lock only for tools whose domain function locks it (`setOrgRole`): a per-tool `liveLock: 'admins'` flag, as REVIEW-db suggested. Everything else takes the single actor-row lock.

### N8 (minor): docs are inaccurate in places (sampled below)

- Protected-resource metadata: `apps/mcp/AGENTS.md:53` says it is served "**only** at `/.well-known/oauth-protected-resource/mcp`", but `apps/mcp/src/oauth/metadata.ts:38-40` still serves the root form. MINOR-15 is not fixed and the doc is wrong.
- `docs/deploy/mcp.md:168` says "two new migrations"; there are three.
- AGENTS "then one query for jti, family, user": verify does two (`tokens.ts:578-600`).

### Other residuals

- **m1. `revokeAllForUser` has no caller.** MINOR-10 is unchanged, but the repository has no deactivation write.
- **m2. Proxy-count edge.** `TRUSTED_PROXY_COUNT` has no boot warning when the count is greater than 0 and `X-Forwarded-For` is absent (requested in MAJOR-1).
- **m3. Profile change limit.** The F7 limit is an in-process ledger (`me/write/profile.ts:27-74`). It resets on restart and is not shared with web, so it is PARTIAL by its own admission.
- **m4. Probe race in `assertLiveInTx`.** The unlocked probe (`live.ts:52-61`) chooses the lock order. A user promoted between the probe and the lock holds their own row out of order. This is rare, and the retry covers it.
- **m5. `--passWithNoTests` with explicit file lists.** Every `test:db` script names its files explicitly. A renamed file turns the CI job green with zero tests. Drop the flag from the `test:db` scripts.
- **m6. Schema residuals.** `labelString` and `isoDateTime` content patterns are F9 residuals.
- **m7. Look-alike client names.** Client-name homoglyphs are not handled (Cyrillic "Сlaude Code"). Two clients with the same name look identical apart from the client-id prefix.

---

## 3. Cold attack pass

### Member account plus a malicious MCP client or page

| Goal | Result |
|---|---|
| Silent consent | No. There is no GET approval. Remembered consent only pre-ticks. The decision route requires the same `Origin`, the nonce and the session. |
| Open redirect | No (`sanitizeNext`). |
| Spoof rate-limit identity | No, if `TRUSTED_PROXY_COUNT` is right (boot refuses a missing value). |
| Get tier-2 scopes without a click | No. Step-up scopes are never stored, and the web role filter applies (`loadGrantableScopes`). |
| Read others' sessions or transcripts | No. Org and team visibility comes from `resolveTeamVisibility` and `orgVisibleUserIds`. Transcript search is admin-only. `grants_request` needs another admin's tier-2 approval, and self-approval is refused. |
| Persistence after the user revokes | No for a code-minted family (the consent is revoked too). **Yes via N2** if the member steals another user's refresh token. |
| Injection into an admin's agent | Display names, justifications and client names are fenced. The approval page quotes the client name. Grant previews show who, what and why, quoted. |
| Hide from security alerting | A member can still turn off `share_metadata_with_org`, which removes their sessions from `secret_exposure` (`evaluate-alerts.ts:452-466`). This predates the change, and the MCP privacy write is tier 2. It is worth an owner decision. |
| Exhaust resources | Possible: N1 (token rows), N5 (NAT lockout), and IPv6 `/64` bucket flooding (MINOR-12, accepted). |

### Prompt-injected `ORG_ADMIN` agent

With tier-1 scopes only, the agent can change non-security rules, model policy, non-sensitive job schedules, unsilence rules and acknowledge non-security events, all audited.

It cannot:

- silence or disable `secret_exposure`, or raise its threshold or shorten its window;
- disable, schedule or run `evaluate-alerts`;
- touch any channel;
- change any role or approve any grant;
- change retention;
- read individual sessions through the admin bypass.

All of those need `admin:privilege` or `org:sessions`, a non-remembered consent and a per-call web approval that shows the exact sink or target.

Other checks:

- **Self-escalation** (self org-role, self team-role, self-approval, promotion to admin, demoting an admin) is refused before an approval is requested.
- **Audit dodge:** I found none. The audit row is written inside the transaction and writes fail closed (`pipeline.ts:841-848`). Reads are audited before data is returned and fail closed. Dedupe keys carry every target, and a justification is never deduped.
- **Persistence:** the agent can create new families for its own user only. It cannot mint hook tokens.

### Web app behaviour

I spot-checked the diff since the access review:

- **Alerts, jobs and model-policy adapters** were consolidated onto `webActionCtx`/`toActionResult` with `inlineNotFound` kept.
- **Callback** (`api/auth/callback/route.ts`): the intended changes are present, namely `GITHUB_ALLOWED_ORG` enforced on browser login (fails closed if GitHub errors) and deactivation checked before the upsert.
- **Grant hours** above 720 are now rejected instead of clamped.

No unintended change was found. The release notes must call out that browser logins now fail closed when `GITHUB_ALLOWED_ORG` is set and the GitHub membership check fails.

---

## 4. Release readiness

### Migrations

- Fresh and upgraded databases converge (X1, plus the prior E1-E5).
- They are idempotent, and the checksums are pinned.
- The lock behaviour is not as documented (N3). The stop-writers runbook is the real mitigation; keep it at the top of the release notes.

### Configuration and deployment

- **Env, compose, helm, Traefik.** These are consistent with `docs/deploy/mcp.md`:
  - compose has a single `mcp` service and binds to loopback;
  - the Traefik overlay applies `ports: !reset []` plus a path allowlist that excludes `/readyz`;
  - helm runs `replicas: 1` with `Recreate`, and requires `trustedProxyCount`;
  - `.env.production.example` documents `TRUSTED_PROXY_COUNT`, `MCP_HMAC_KEY` and `MCP_BIND`.
- **Hostnames.** `MCP_PUBLIC_URL` (issuer, https, no trailing slash) and `WEB_PUBLIC_URL` are required, and web needs `MCP_PUBLIC_URL`. On an upgrade without that config, `mcp` crash-loops while the other services keep running. This is documented.

### CI

- The `db-tests` job runs `db:deploy` against timescale pg18, then the `test:db` scripts of `db`, `ingest`, `oauth`, `actions` and `mcp`.
- CI still does not run `bun run build` (documented).
- The `--passWithNoTests` risk is m5.

### Docs claims verified (10)

| # | Claim | Result |
|---|---|---|
| 1 | 63 tools: me 23, team 11, org 10, admin 17, grants 2 | ✓ snapshot |
| 2 | Write transaction 10 s / 5 s | ✓ `pipeline.ts:54` |
| 3 | Body limit 1 MiB | ✓ `server/index.ts:46` |
| 4 | Idle sessions evicted after 30 min | ✓ `sessions.ts:29` |
| 5 | Protocol pins `2025-11-25` and `2025-06-18` | ✓ |
| 6 | GC hourly, first run after 60 s | ✓ `gc.ts:7-9` |
| 7 | Confirmation TTL 5 / 10 min | ✓ `confirmations.ts:13` |
| 8 | Token failures keyed on IP only | ✓, see N5 |
| 9 | PRM served only in the suffixed form | ✗ N8 |
| 10 | "Each directory is one transaction / lock_timeout fails fast" | ✗ N3 |
| — | Kill-switch command runnable in the container | ✗ N4 |

### Hygiene

- **Dev- or test-only code reachable in production:** none found in `apps/mcp/src`. `FakeDb` and the test seams live under `test/`. `resetProfileLedger` is an exported seam, harmless.
- **Leftover TODOs:** none in the new packages, `apps/mcp/src` or the web oauth paths.
- **Secrets:** none in the repository. The matches are test fixtures (`ghp_aaaa…`, Slack fixtures assembled at runtime, `-----BEGIN PRIVATE KEY-----test`). `.claude/worktrees` is not tracked.

---

## Verdict: GO-WITH-CONDITIONS

Every prior blocker is closed or reduced to a bounded residual. The protocol core, the tiering and the audit invariants are sound. MCP must not be enabled on a public deployment until items 1–3 land. Items 4–5 are needed for operability of this release.

### Ordered must-fix list

1. **N2:** close the refresh-race eviction. Treat a replayed `race_loser` as reuse, or at minimum add the alert and the Connections signal that MAJOR-2 required. Add a DB test of X6.
2. **N1 (with B1 and M3):** persist `absolute_expires_at`, delete expired token rows individually, use keyset batches, and wrap each GC step in its own `try`. Add a DB test at millions of rows.
3. **N3 (with M5):** use session-level `SET lock_timeout` (or `PGOPTIONS` in the runner), fix the docs and migration comments, and make test (e) use the real `prisma migrate deploy`.
4. **N4:** ship the disable-client command in the image, or provide an admin action, and test the documented invocation.
5. **N5:** use a `(ip, client_id)` failure budget plus a higher per-IP ceiling, with NAT-friendly defaults.
6. **Minors:** N8 doc fixes (drop or document the root PRM route), N6 nested retry, N7 per-tool admin-set lock, and m1–m7.
