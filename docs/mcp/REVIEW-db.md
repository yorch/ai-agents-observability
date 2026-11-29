# M27 adversarial review: database, migrations, concurrency

Reviewer scope: DESIGN section 2 and row M27; REVIEW-design F1. Branch
`claude/affectionate-brahmagupta-zu2r1k` at `4f51427`. Covered:

- `packages/db/prisma/schema.prisma`
- `prisma/migrations/20261128000000_mcp_oauth`
- `prisma/migrations/20261129000000_grant_denied_audit`
- `packages/oauth/src/{codes,tokens,confirmations,consent,revocation,gc}.ts`
- `packages/actions/src/{roles,grants,live-admin}.ts`
- the call sites that matter for locking: `apps/mcp/src/auth/live.ts`, `apps/mcp/src/server/pipeline.ts` and `packages/actions/src/profile.ts`

## What was executed and what was only read

I ran everything against a **throwaway PostgreSQL 16.15** cluster: `initdb` in the session scratchpad, on 127.0.0.1:55432. It was torn down afterwards. The scripts are in the scratchpad, not in the repo.

**TimescaleDB is not installed in the sandbox.** Two consequences:

- `0001_init.sql` (hypertable, caggs, compression) was never executed.
- Layer 2 was exercised in two ways:
  - `0002`–`0004` were applied with `psql`.
  - The real `applySqlMigrations()` runner was called twice, with `0001` pre-recorded in `_db_sql_migrations`.

  This is enough for this change, because neither new directory touches a layer-2 object. The CI `db-tests` job (timescale pg18) remains the only place that runs every layer at once.

The executed runs, each with its result:

| # | Experiment | Result |
|---|---|---|
| E1 | Fresh DB: `prisma migrate deploy` (the runner's exact command), then `0002`–`0004` | Applies cleanly. `0004` prints NOTICE-only skips. |
| E2 | Upgraded DB. The previous release's migration set (`main`: init only) is deployed from a scratch copy, then `0002`–`0004`, then 1 000 audit rows and three users are seeded. After that, the branch's `migrate deploy` runs. | Applies cleanly. The `pg_dump -s` output is **byte-identical** to the fresh DB. |
| E3 | Both new `migration.sql` files re-applied verbatim as one simple-protocol query (one implicit transaction) | No-op. The dump is identical, with no duplicate enum labels. |
| E4 | Pre-`0004` install. The init has the 3 late values stripped and is recorded as applied. Then the branch deploy runs, then `0004`. | Converges. Enum order is `…, GRANT_DENIED, HOOK_TOKEN_REVOKED, ADMIN_JOB_TRIGGERED, ADMIN_JOB_CONFIG_CHANGED`, exactly as DESIGN 2.2 predicts. The set is equal. |
| E5 | `prisma migrate diff --from-migrations --to-schema --exit-code` (shadow DB), and `--from-config-datasource` against the fresh DB | Both exit 0 with "No difference detected". |
| E6 | Failure atomicity. A wrong-shaped `audit_log_context` is pre-created, then the branch deploys. | Prisma rolls the whole file back: no `oauth_clients`, no new enum values. It records the migration as failed, and later deploys refuse with **P3009** until someone runs `migrate resolve` by hand. |
| E7 | Lock behaviour. One open writer transaction on `audit_log` is held while the upgrade deploy runs. | The deploy waits on `ShareRowExclusiveLock` on `audit_log`, with no `lock_timeout`, and continues only once the writer commits (major M5). |
| E8 | `packages/db` `test/oauth-migration.test.ts` (DB-gated) plus the three text tests | All pass on PG16. |
| E9 | `packages/oauth` `test/concurrency.db.test.ts` | 6/6 pass. |
| E10 | Real `setOrgRole` (packages/actions) over 30 rounds: 3 admins demoting each other, with 6 parallel calls plus an `approveGrant` in each round | **0 orphaned-admin states, 0 deadlocks.** The web-channel last-admin guard holds. |
| E11 | The `setOrgRole` lock sequence prefixed by the MCP pipeline's `assertLiveInTx` (`FOR SHARE` on the actor), with two admins in two connections | **Deadlock detected** (B2) |
| E12 | Real `updateProfile`, 4 parallel calls by one user × 20 rounds | **60 of 80 calls died with `deadlock detected`** (B2) |
| E13 | Code exchange racing `revokeConsent`, in two connections | **The access token stays live after consent was revoked** (M1) |
| E14 | Real `runGcWithLock` on 340 k token rows, 40 k live families and 5 000 idle clients | **GC fails completely** (B1). With four `client_id` indexes added, the same delete took 85 ms. |
| E15 | Real `consumeConfirmation` with no `mcpSessionId` | **`22021 invalid byte sequence for encoding "UTF8": 0x00`** (m1) |

The rest was established by reading the code.

---

## Blockers

### B1 (blocker): OAuth GC wedges permanently at modest scale, and an unauthenticated attacker can trigger it

**Evidence**

- `packages/oauth/src/gc.ts:101-112` runs every GC step in **one** Prisma interactive `$transaction` with the default 5 s timeout. Steps run in order: idle clients, codes, confirmations, requests, tokens.
- **No `client_id` index exists** on `oauth_tokens`, `oauth_authorization_codes`, `oauth_authorization_requests` or `oauth_confirmations`. See `schema.prisma:969,990,1015-1017,1058` and the migration's `CreateIndex` list. All four carry `ON DELETE CASCADE` from `oauth_clients`. Every client deleted by `gcIdleClients` (`gc.ts:70-81`) therefore triggers a sequential scan of each child table, and the `none: {}` anti-joins scan them too.
- `gcTokens` (`gc.ts:53-67`) materialises every "alive" family id and binds the list as `NOT IN (...)` parameters.

**Repro (E14)**

| Call | Result |
|---|---|
| `runGcWithLock` | `Transaction API error … timeout 5000 ms, however 71688 ms passed`. Everything rolls back. |
| `gcIdleClients` alone | 69.6 s for 5 000 clients. With a `client_id` index it takes 0.085 s. |
| `gcTokens` alone | `The query parameter limit supported by your database is exceeded` once alive families pass ~32 k |

In production the MCP pool's `statement_timeout` (15 s default) cancels the statement first. Either way the next hourly run hits the same rows and fails the same way, forever. `runOAuthGcOnce` only logs `mcp.oauth_gc.failed`.

The following facts make this an attacker-triggerable failure:

- DCR is unauthenticated, at 10 per hour per IP. Junk clients become "idle" after 14 days, so one IP adds ~240 deletable clients per day.
- A live refresh family keeps **all** of its rows (`gc.ts:49-52`), and a 10-minute access TTL means about 6 rotations per active hour. `oauth_tokens` therefore grows to millions of rows, and each cascaded delete gets slower.

Once GC wedges, expired codes, requests and confirmations also stop being collected, because they share the rolled-back transaction.

**Fix**

1. Add `@@index([clientId])` to `OAuthToken`, `OAuthAuthorizationCode`, `OAuthAuthorizationRequest` and `OAuthConfirmation`, in a **new** migration directory hardened with `CREATE INDEX IF NOT EXISTS`. Do not edit `20261128000000_mcp_oauth`. It has already been applied by CI and by developer databases, and the drift trap applies.
2. Rewrite `gcTokens` as one statement:

   ```sql
   DELETE FROM oauth_tokens t
   WHERE t.expires_at < $cutoff
     AND NOT EXISTS (
       SELECT 1 FROM oauth_tokens a
       WHERE a.family_id = t.family_id AND a.expires_at >= $cutoff
     )
   ```

   On the same 340 k-row data set this took 172 ms.
3. Give each step its own short transaction. Take `pg_try_advisory_xact_lock` in each one, or take it once on a dedicated connection. Delete in batches (`… WHERE ctid IN (SELECT ctid … LIMIT 5000)`), and pass an explicit `timeout`.
4. Add a DB-gated test: a few thousand idle clients plus a large token table, asserting GC completes within its budget.

### B2 (blocker): lock-upgrade deadlocks on `users`; the MCP channel breaks F3's ordered-lock guarantee

**Evidence**

- `packages/actions/src/roles.ts:46-48`: `lockActor` takes `FOR SHARE` on the actor row.
- `profile.ts:47-48`: `liveTx` then runs `tx.user.update` on **the same row**.
- `apps/mcp/src/auth/live.ts:34-38`: every MCP write first takes `FOR SHARE` on the actor (`assertLiveInTx`). Domain functions then lock again:
  - `lockActiveAdmins` (`roles.ts:100-105`) takes `FOR NO KEY UPDATE`, which includes the actor's own row.
  - `lockActor` followed by `user.update` behaves the same way.

Two transactions holding `FOR SHARE` on the same row, which both then upgrade, form a guaranteed deadlock. The same happens with two rows taken in opposite order.

**Repro**

- E12: two or more concurrent `updateProfile` calls by one user (a double-submitted form, or an agent issuing parallel calls) give 60 deadlocks out of 80 calls. Only one call per round succeeds.
- E11 shows the MCP case:
  1. Admin A's `admin_set_org_role` holds `SHARE(A)`.
  2. Admin B's holds `SHARE(B)`.
  3. Each then runs `lockActiveAdmins … ORDER BY id`.
  4. Result: `ERROR: deadlock detected … while locking tuple in relation "users"`.

The `ORDER BY id` in `lockActiveAdmins` cannot help once a lock out of order has already been taken. The web path (E10) does not deadlock, because `setOrgRole`'s `inTransaction` takes no earlier lock. The failure is specific to MCP plus that action.

This code is new on this branch: `main` has no `packages/actions`.

**Fix**

1. Lock the actor in the strongest mode the transaction will need, **once**, first.
   - For self-row writes: `lockActor(…, { mode: 'NO KEY UPDATE' })`. Or skip the separate lock and make the write conditional: `UPDATE users SET … WHERE id = $actor AND deactivated_at IS NULL`, then check the count.
   - For MCP tools whose domain function takes the ordered admin lock: let the tool definition declare `liveLock: 'domain'`, so `assertLiveInTx` skips its `FOR SHARE`. The domain lock already re-checks the actor. Alternatively, have `assertLiveInTx` call `lockActiveAdmins` itself when the actor is an admin.
2. As a backstop, retry the whole interactive transaction once on SQLSTATE `40P01` or `40001` in `inTransaction`, `liveTx` and the MCP write wrapper.
3. Add DB-gated tests: parallel same-user `updateProfile`, and two admins calling `admin_set_org_role` at the same time through the real pipeline transaction.

## Major

### M1 (major): a code exchange racing a consent revocation leaves a live token, and the refresh row can be resurrected

**Evidence**

- `tokens.ts:144-164`: `assertUserAndConsentActive` reads `oauth_consents` with a plain `SELECT`.
- `consent.ts:123-141`: `revokeConsent` updates the consent, then runs `revokeUserClientTokens`. Under READ COMMITTED, that `UPDATE oauth_tokens …` cannot see the exchanging transaction's uncommitted inserts. Nothing makes it wait for them.
- `verifyAccessToken` (`tokens.ts:433-471`) never checks consent.

The refresh path is safe. Its consume locks the parent row, so the revoking `UPDATE` waits and then marks the parent revoked, and `isFamilyRevoked` kills the children. A brand-new family from code exchange has no such anchor.

**Repro (E13)**

1. The exchange reads `revoked_at = null`.
2. `revokeConsent` commits, reporting `UPDATE 1` on the consent and `UPDATE 0` on tokens.
3. The exchange commits.
4. Result: `ACCESS | live = t` while the consent is revoked.

The access token works for up to 600 s. The refresh row stays unrevoked. It fails while the consent is revoked, but becomes usable again if the user later re-consents, because `recordConsent` sets `revokedAt: null`.

**Fix**

- Read the consent row `FOR SHARE` with raw SQL inside the exchange transaction (and in refresh, for symmetry). The revoker's `UPDATE oauth_consents` then waits for the mint to commit, and its next statement sees the minted rows.
- Optionally, have `verifyAccessToken` join `oauth_consents.revoked_at` as well.
- Add the two-connection test to `concurrency.db.test.ts`.

### M2 (major): the "live re-check" of the token is not locked, although the docs say it is

`apps/mcp/src/auth/live.ts:48-56` re-reads the access row and `isFamilyRevoked` with plain `SELECT`s. `apps/mcp/AGENTS.md` ("actor, token and family re-verified `FOR SHARE`") and the comment at `live.ts:15` claim otherwise.

The race: a revocation (`revokeFamily`, or `revokeConsent` reaching `revokeUserClientTokens`) commits after the read but before the write commits. The write still commits, after the user was told the connection was revoked, and nothing serialises the two.

**Fix:**

- Lock the token row: `SELECT … FROM oauth_tokens WHERE id = $jti FOR SHARE`. The family revocation's `UPDATE` then waits for the in-flight write, as the docs say.
- Check the family under the same rule. Locking the family's rows is unnecessary once the jti row is locked, because `revokeFamilyRows` updates that row too.
- If the stated semantics are actually "next request", fix the docs instead.

### M3 (major): the GC transaction is all-or-nothing

This is related to B1, but stands on its own. A single failing step rolls back steps that had succeeded. `gcIdleClients` also deletes clients that have an **in-flight authorization request**, because `authorizationRequests` is not among its `none` filters. The cascade then removes the request mid-flow, and the consent insert fails its FK check with a 500. Rare.

**Fix:** per-step transactions (B1, fix 3), and add `authorizationRequests: { none: {} }` to the filter.

### M4 (major): no guard stops an applied post-init directory from being edited

This is the drift trap that bit three times. `audit-action-catchup.test.ts` and `oauth-schema-parity.test.ts` check content, not immutability. If someone appends a column or enum value to `20261128000000_mcp_oauth` after a release:

- Every text test passes.
- `migrate diff --from-migrations` is still empty, because the edited file now matches the schema.
- Every upgraded database silently lacks the change.

The `IF NOT EXISTS` hardening adds a second silent mode. A pre-existing table with the wrong shape is skipped rather than failing. E6 shows a wrong shape *with* a later dependent index does fail; without one it passes silently. Test (c) only drops objects; it never alters them.

**Fix**

- Add a test that pins the `sha256` of every committed `prisma/migrations/*/migration.sql` except the newest unreleased one. A change then needs an explicit fixture edit, argued in the diff.
- Have the runner (or the DB-gated test) compare the seven tables' `DUMP_SQL` against the fixture on a **live** database, not only on a freshly built one.

### M5 (major for upgrades): the migration takes `SHARE ROW EXCLUSIVE` on `users` and `audit_log` with no `lock_timeout`, and a failure needs manual P3009 recovery

The FK adds lock `users` from `oauth_authorization_codes_user_id_fkey` onward, then `audit_log` last, all in one transaction. Compose runs `migrations-runner` before recreating `web`, `ingest` and `mcp`, so **old services are still writing** while it runs.

E7: one open `audit_log` writer stalls the deploy indefinitely. While the deploy waits, it holds `users` (logins, `lastSeenAt` updates) and queues every new `audit_log` insert, and `writeAudit` sits on audited reads. Adding a `lock_timeout` turns this into E6's failure mode instead: P3009, which needs a human to run `prisma migrate resolve --rolled-back 20261128000000_mcp_oauth`.

**Fix**

- Document in the upgrade notes to stop `web`, `ingest` and `mcp` (or scale them to zero) before running the runner for this release.
- Or have `run.ts` set `lock_timeout` through `PGOPTIONS` and, on P3009 for this specific directory, run `migrate resolve --rolled-back` and retry. The hardening makes a retry safe.
- Either way, add the recovery command to `docs/deploy/release-process.md`.

## Minor

- **m1: a NUL byte in a bind parameter.** `confirmations.ts:246` substitutes `'\u0000no-session'` when `mcpSessionId` is absent. Postgres rejects it (`22021`, E15), so `consumeConfirmation` throws and aborts the write transaction. Today's `apps/mcp` is always stateful, so this is latent. A stateless transport, or any web or other caller, hits it. **Fix:** when `mcpSessionId` is undefined, use `{ mcpSessionId: null }` as the only allowed branch.
- **m2: a sequential scan on the refresh race path.** `tokens.ts:383-385` queries `{ kind: 'ACCESS', parentId: { in: … } }` without a `familyId` filter, and `parent_id` has no index. Every race-path refresh scans the whole `oauth_tokens` table. **Fix:** add `familyId: row.familyId`.
- **m3: a hot row on `oauth_clients`.** `tokens.ts:133` updates `oauth_clients.last_used_at` on every mint, inside the token transaction. All exchanges and refreshes for one client serialise on that row lock until commit; there is no deadlock, but throughput suffers. **Fix:** throttle it like `verify.ts`'s `lastUsedAt` (only when older than N minutes), or move it outside the transaction.
- **m4: lost update in `recordConsent`.** `consent.ts:89-117` reads, unions, then upserts. Two concurrent consents for the same `(user, client)` lose one scope set. **Fix:** `SELECT … FOR UPDATE` on the consent row first, or do the union in SQL.
- **m5: possible deadlock in `approveAllPending`.** `grants.ts:171,186-207` updates grants in `findMany` order with no `orderBy`. Two concurrent bulk approvals can lock rows in different orders. **Fix:** `orderBy: { id: 'asc' }`.
- **m6: fragile NULL handling in `isFamilyRevoked`.** `tokens.ts:59-65` uses `NOT: { revokedReason: 'access_revoked' }`, which excludes rows whose `revoked_reason` is NULL. Every current writer sets a reason, but a future `revokedAt`-only write would silently stop counting as a family revocation. **Fix:** an explicit `OR: [{ revokedReason: null }, { revokedReason: { not: … } }]`.
- **m7: account deletion leaves residue.** `revokeAllUserTokens` (`revocation.ts:35-46`) has no callers. `run-deletions.ts:79-103` deletes the actor's audit rows, then the user, outside one transaction. An MCP-audited call landing between the two leaves an audit row (actor and target `SET NULL`) plus its `audit_log_context` row (client id, jti, request id, tool). These are ids, not PII, but they are residue the deletion was meant to remove. **Fix:** at the start of deletion, revoke all the user's tokens (and set `deactivated_at`), then do the deletes in one transaction.
- **m8: secrets stored in plaintext.** These are stored as-is: `consent_nonce`, `approval_nonce` and `oauth_authorization_requests.id`. They are short-lived and need the web session too, but unlike the code, refresh and confirm tokens they are not hashed. Acceptable; document it.
- **m9: Prisma's interactive defaults (5 s / 2 s `maxWait`) apply to every `inTx` in `packages/oauth`.** Under pool pressure, token requests fail with `Unable to start a transaction`, which surfaces as `server_error`. Consider passing `WRITE_TX_OPTIONS` there too.

## Items checked and found correct

- **Single-use enforcement.** The unique indexes on `code_hash`, refresh `token_hash` (multiple NULLs allowed for access rows) and confirmation `token_hash` exist. Consumption is by conditional `updateMany` (`codes.ts:134-140`, `tokens.ts:347-350`, `confirmations.ts:236-251`, approval at `184-194`). Under READ COMMITTED the loser blocks on the row lock and re-evaluates its WHERE against the committed version (EvalPlanQual), so it gets `count = 0`. The code-replay revocation sees the winner's committed tokens, because each statement takes a fresh snapshot (E9).
- **Last-admin guard (web channel).** It is correct under concurrency (E10). EvalPlanQual drops a just-demoted row from the locked admin set, so the second demoter sees `[A]` and is refused.
- **Enum `ADD VALUE IF NOT EXISTS` inside Prisma's implicit transaction.** It is legal on PG ≥ 12, and neither file uses a new value. Each Prisma directory is its own transaction, so `20261129` may reference values from `20261128`, although it does not need to.
- **ON DELETE.** User deletion cascades every OAuth row: codes, tokens, consents, confirmations. `audit_log` → `audit_log_context` is `CASCADE`, so the deletion job's `auditLog.deleteMany` removes the context rows. `audit_log_context.client_id` deliberately has no FK, so audit history survives client GC. There is no audit-retention sweeper, so there is no orphan path from retention.
- **Index coverage on the hot paths.** Covered paths: refresh lookup by hash, jti by primary key, family revoke and `isFamilyRevoked` (`family_id`), per-user revoke and `listActiveFamilies` (`user_id, revoked_at`), consent by primary key, GC by `expires_at`, the audit feed (`target_user_id, ts DESC`), and the context join (primary key). The exceptions are B1 (`client_id`) and m2 (`parent_id`).
- **Advisory lock.** `pg_try_advisory_xact_lock` cannot leak across pooled connections. It is released at commit or rollback, including after the timeout.
- **`run_kind` guard.** None of the new SQL reads `sessions` or `events`. `listOwnAuditLog` uses `getPrisma()`. Nothing new needs `run-kind-exempt`.
- **Would the existing tests catch drift?**
  - Schema change without a migration: yes, via the `migrate diff` in (d) and the enum set in catch-up.
  - Missing guard: yes, via the parity regexes.
  - Edit to an already-applied directory: **no** (M4).
  - Wrong-shaped pre-existing object: **no** (M4).
  - None of B1, B2, M1, M2 or m1 is covered by any current test.

## Verdict

**Not ready to ship.** The migrations themselves are sound:

- Fresh, upgraded, applied twice and pre-`0004` databases all converge.
- `migrate diff` is empty.
- The enum and transaction handling is correct.

The SQL around them has two blockers (B1, B2) and two revocation-semantics holes (M1, M2), and all four were reproduced against real Postgres.

### Fix order

1. **B1:** a new migration directory adding `client_id` indexes on the four child tables. Rewrite `gcTokens` as one `NOT EXISTS` delete. Per-step, batched GC transactions. Add `authorizationRequests: none` (M3).
2. **B2:** a single strongest-first actor lock (`NO KEY UPDATE`, or a conditional `UPDATE`) for self-row writes. Have MCP skip `assertLiveInTx`'s `FOR SHARE` for tools whose domain function takes the ordered admin lock. Retry once on `40P01`/`40001`.
3. **M1:** lock the consent row `FOR SHARE` in the exchange (and refresh). Optionally check consent in `verifyAccessToken`.
4. **M2:** `FOR SHARE` on the access-token row in `assertLiveInTx`, or correct the docs.
5. **m1:** remove the NUL sentinel.
6. **M4:** pin migration-file checksums, and compare the live-database shape in the runner or test.
7. **M5:** upgrade runbook (stop services first), and P3009 recovery documented or automated.
8. **Tests:** DB-gated tests for items 1–5, added to the existing `db-tests` CI job.
9. **m2–m9.**
