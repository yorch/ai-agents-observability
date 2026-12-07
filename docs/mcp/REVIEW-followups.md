# Adversarial review: post-v3.2.0 follow-up batch

Scope: `git diff origin/main..HEAD` on `claude/affectionate-brahmagupta-zu2r1k`, excluding
`apps/hook` (the hook queue had its own review, see `REVIEW-hook-queue.md`). Workstreams A to H
as briefed. Reviewer posture: attacker plus release gatekeeper. Claims were checked, not trusted.

## What was executed and what was only read

**Executed:**

- A throwaway PostgreSQL 16 in `/tmp/pgr` on port 55441, without TimescaleDB. Torn down afterwards.
  - Applied every `packages/db/prisma/migrations/*` directory to a fresh database.
  - Applied the chain up to `20261201000000` to a second database, then the two new directories,
    each twice.
  - Compared the `AuditAction` `pg_enum` order across the two. Ran
    `prisma migrate diff --from-migrations ... --to-schema ...`.
  - Ran the real `eraseUserRows` against a seeded user.
  - Inserted an `audit_log` row with a non-existent `target_user_id`.
  - Ran `countDistinctToolCalls` over 500 rows sharing one request id, with `EXPLAIN`.
  - Probed Prisma 7 nested `$transaction` on a transaction handle (backend pid, txid, rollback).
- `parseRedirectUri` and `redirectDisplayHost` against an adversarial corpus (bun script in the
  scratchpad).
- `bun build` of `apps/ingest` into the scratchpad.
- `bun run --cwd apps/mcp test`: 2413 passed.
- A byte-for-byte `diff` of the three `apps/web/test/fixtures/legacy-*.ts` files against
  `git show origin/main:<route>`.

**Read only:** everything else, including the lock-order analysis, the CI expressions and the
web route equivalence.

---

## Findings, ranked

### M1 (major): the "durable" org_search_transcripts daily cap can be bypassed with a constant `X-Request-Id`

The fix counts `COUNT(DISTINCT audit_log_context.request_id)`
(`packages/queries/src/audit-queries.ts:574`). That request id is **caller-supplied**:
`apps/mcp/src/lib/request-meta.ts:16-19` accepts any `X-Request-Id` matching
`^[A-Za-z0-9._-]{8,64}$`. The value flows into `meta.requestId` (`server/index.ts:501`), then
`auditData` (`packages/access/src/audit.ts`, `requestId: meta.requestId`).

**Exploit:** an MCP client (or a prompt-injected agent driving a client it controls) sends
`X-Request-Id: aaaaaaaa` on every `tools/call`. Every org_search_transcripts row then carries the
same request id, so the count stays at 1 forever. The 200-per-day cap on full-text search over
every user's transcripts is gone. Only the per-minute `expensive` bucket (20/min, about 28,800/day)
remains.

**Executed:** 500 rows with one fixed request id gave `countDistinctToolCalls(...) = 1`.

**Fix:** never count a value the caller controls. Pick one:

- Keep the caller's id for logs only, and mint a separate server-side id (`crypto.randomUUID()`)
  for `audit_log_context.request_id`.
- Count something server-minted, for example `COUNT(DISTINCT (request_id, token_jti, date_trunc('second', ts)))`.
- Add a dedicated per-call marker row.

The first is the cleanest. Also add a test that sends a fixed `X-Request-Id` twice and expects 2.

### M2 (major): the grants_request existence oracle is NOT removed for `target_user_id`

`apps/mcp/src/tools/grants/index.ts:86-101` dropped the explicit lookup. However, `requestGrant`
(`packages/actions/src/grants.ts:64-75`) writes a `GRANT_REQUESTED` audit row with
`targetUserId`, and `audit_log.target_user_id` has a foreign key to `users`
(`migrations/20260814000000_init/migration.sql:691`).

**Executed:** inserting with a random uuid failed with `P2003`, constraint
`audit_log_target_user_id_fkey`.

**Effect:** for an existing user (active or **deactivated**) the apply succeeds and files a grant
request. For a non-existent id, the FK error escapes `inTransaction` (`outcomeFromThrown` rethrows
non-action errors) and surfaces as the generic `internal` tool error, logged at error level.

So the uniformity claim in the code comment is false:

- Status differs (applied vs internal).
- Side effects differ (grant row plus audit row vs none).
- Logs differ.
- The preview is now uniform, but the apply is not.

`target_session_id` has no FK and is genuinely uniform. Practical impact is limited, because v4
UUIDs are not guessable, so the oracle confirms candidate ids rather than enumerating them. But
the review claim is wrong, and a probe produces a server error rather than a clean refusal.

**Fix:** pick one:

- Validate inside `requestGrant` in the transaction and return a uniform `invalid_input`/`conflict`
  for any target that is missing or deactivated. This is still an oracle, but an honest one, and
  the brief accepts that requesters can see the org.
- Write the audit row without `targetUserId` (put it in the justification, or in a new non-FK
  column) so the outcome is identical.

In either case, map P2003 to an action error rather than `internal`.

Adjacent, pre-existing, worth a task: `access_grants.target_user_id` has no FK. If the target user
is erased while a request is pending, approving it writes `GRANT_APPROVED` with a dangling
`targetUserId` and fails on the same FK. `approveAllPending` then fails for **every** pending grant
until someone revokes that one. `eraseUserRows` should revoke grants targeting the user.

### M3 (major, defence in depth; pinned by the new test): the consent and approval pages get a weaker CSP than every other page

`apps/web/test/oauth-effective-headers.test.ts` proves the precedence claim. The proxy's header
overrides `next.config.ts`'s header with the same name. The result is that on `/oauth/consent` and
`/oauth/approve` the effective CSP is exactly `frame-ancestors 'none'`
(`apps/web/src/proxy.ts:21-28`).

The global policy (`next.config.ts:22-34`: `default-src 'self'`, `script-src 'self' 'unsafe-inline'`,
`connect-src 'self'`, `img-src 'self' data:` ...) is therefore **dropped** on exactly the two pages
that render attacker-controlled text: the client name, the step-up summary rows and the redirect
display. The test asserts this as the desired state (`expect(...).toBe("frame-ancestors 'none'")`
and the `overridden` list), so a future fix will look like a test failure.

React escaping makes this defence in depth rather than a live XSS. Even so, any future
`dangerouslySetInnerHTML` or markdown slip on these pages would face no CSP at all.

**Fix:** set the proxy CSP to the global policy plus `frame-ancestors 'none'` (export one builder
used by both), and change the test to assert that the effective CSP is a superset of the global
one. Do not add `form-action` without testing the 303 to custom-scheme redirects.

### m1 (minor): the profile no-op guard is fine, but the step-up deny audit row differs from the approve row

- **Deny row** (`apps/web/src/lib/oauth-consent.ts:445-462`): context `channel: 'WEB'`,
  `requestId` holds the confirmation id, `toolName` holds the tool, `justification: tier=2`, and
  **no ip/userAgent**.
- **Approve row** (`packages/oauth/src/confirmations.ts:198-203`, via `oauth/db.ts writeAudit`):
  `channel: 'MCP'`, `justification` holds the tool name, no `toolName`, no `requestId`, and also no
  ip/UA.

The comment "Same shape as auditInTx for a web row" is wrong: auditInTx web rows carry ip and
userAgent. A query or alert that pairs approvals with denials by tool, or reads channel as "who
acted", gets inconsistent answers. Writing a confirmation id into `request_id` also overloads the
column that M1 relies on.

The guards are sound:

- Owner, tier and nonce are checked before the transaction, and re-checked by the guarded
  `updateMany`.
- A non-owner cannot write the row.
- The nonce, arguments and summary are never written.
- A failed audit rolls back and leaves the row pending. That is correct: the agent still cannot
  consume an unapproved tier-2 row, and the user can retry the deny.
- An agent has no handle to make the insert fail: there is no FK on client or tool.

**Fix:** pick one shape for both rows (tool in `toolName`, channel `WEB` for a human click on the
web, ip/UA from the request). Also note that no alert rule consumes `MCP_STEPUP_DENIED`, despite
the comment calling it a security signal.

### m2 (minor): the transcript cap has check-then-act overshoot, and failed calls are uncounted

The count runs in `resolveAccess` (`apps/mcp/src/tools/org/sessions.ts:423`). The row is written
after `searchTranscripts` returns (`:362`), outside any transaction.

- **Overshoot:** concurrent calls can overshoot by the in-flight count, bounded by the 20/min
  `expensive` bucket. With the 15 s statement timeout, that is about 20.
- **Uncounted calls:** a call whose search throws (for example a pathological query that hits
  `statement_timeout`) writes no row and never counts. An admin client can therefore spend 20 × 15 s
  of DB time per minute indefinitely.

The query itself is cheap: `EXPLAIN` shows `audit_log_actor_user_id_ts_idx` followed by the
`audit_log_context` primary key. It fails closed on error. Overcount DoS of a legitimate admin by a
third party is not possible, because only rows with `actor = caller` count.

**Fix (optional):** reserve a row before the search (write the "zero results" row first, then the
per-session rows), so errors count too.

### m3 (minor): IPv6 /48 bucket collateral and ProxyCountWatch noise

`ipRateKey` now keys on /48 (`apps/mcp/src/lib/rate-limit.ts:200`). One abuser in a carrier or
campus /48 exhausts `register` (10/h), `authorize` and failed-auth budgets for everyone in it,
which affects the unauthenticated OAuth surfaces only. Consider two tiers: a tight /64 bucket plus
a looser /48 ceiling, as was done for token failures.

`ProxyCountWatch` logs no addresses or header content, which is good. But with
`TRUSTED_PROXY_COUNT=0`, any client that sends `X-Forwarded-For` triggers
`xff_present_with_zero_proxies` (`:274`) once a minute, forever. That trains operators to ignore
the warning. Consider logging once per process, or only when the count is >0.

### m4 (minor): the custom-scheme matcher is acceptable; the consent display misrepresents opaque URIs

**Corpus results.** Executed against:

- **Rejected as intended:** uppercase schemes, trailing dot, Cyrillic `а`, userinfo, `%3A`,
  fragments, whitespace, invisible characters, schemes over 64 characters and `vscode://` with no
  host.
- **Accepted:** `javascript.x:`, `data.x:`, `file.x:` and `vbscript.a:`. These are harmless,
  because browsers do not treat dotted lookalikes as the real schemes.
- **Matching** is exact: a trailing `/`, a host case change or an added query all fail to match.

**Dotless `cursor`/`vscode`.** These were already accepted before this change, so this is not a
regression. PKCE is sufficient against interception: a local app or extension that hijacks the
`vscode:` handler, or an extension URI authority, receives a code it cannot redeem without the
initiator's verifier.

**Residual issue: consent-screen confusion.** `redirectDisplayHost` builds
`protocol + '//' + host + pathname`. For opaque URIs this invents an authority:
`vscode:anthropic.claude-code/cb` is displayed as `vscode://anthropic.claude-code/cb`, and
`com.example.app:github.com/login` as `com.example.app://github.com/login`.

**Fix:** display `url.href` verbatim for `custom`, and state on the consent page that the code
will be handed to whichever local app handles the scheme.

### m5 (minor): CI and release surface

- `cancel-in-progress: ${{ github.ref != 'refs/heads/main' }}` is a valid boolean expression for
  `push`, `pull_request` (`refs/pull/N/merge`), `merge_group` and `workflow_dispatch`. The group
  includes `github.ref`, so a PR never cancels main.
- `build-binaries.yml` **is** a release dependency (`release.yml:352` dispatches it). Job names do
  not include the runner, so required checks and the release coordinator are unaffected. Still, the
  darwin-arm64 release artifacts now come from `macos-15`. Bun `--compile` with an explicit
  `--target` makes the host largely irrelevant. Run the build-binaries workflow once on a PR before
  tagging.
- `docker.yml`, `release.yml` and `helm-chart.yml` are unchanged.

### m6 (minor, informational)

**me_get_audit_log null-actor rows.** These can only be system rows that target the user.
`ADMIN_JOB_TRIGGERED` has no target, and the judge uses an operator actor. Rows left behind if a
user were deleted outside `eraseUserRows` would also qualify, because the actor FK is
`ON DELETE SET NULL`, not RESTRICT as the `run-deletions.ts` comment says. The web page already
shows them, so there is no new exposure.

**Profile audit:**

- The race holds by analysis: the actor row lock is taken first, then a READ COMMITTED count in a
  new statement.
- Channel confusion holds: only MCP context rows count, and web writes none. The tool cannot write
  on the web channel.
- No-op handling holds: the input schema `.trim()`s, so preview and apply agree.
- The email address is never in the row, only the field names.
- `rate_limited` maps to `action_result` on web (never produced there) and to `rate_limited` on MCP.
- No reader other than the subject's own feed lists `audit_log`.
- Only one row is written per change (verified by test).

**ActionError fixed text.** This is sound. The remaining interpolations are developer field names
(`requireUuid`, `sessions.ts:93`). The input-validation `issues` echo `path.join('.')`, which can
include caller-chosen record keys. That is the caller's own text going to its own model, and it is
pre-existing.

**Cell tightening.** I audited every producer under `apps/mcp/src/tools`:

- `toCell` wraps every string.
- `iso()` uses `toISOString`, which matches `DATE_RE`.
- Enum and `HH:MM` cells match `ID_RE`.

No runtime output failure was found, and the full apps/mcp suite passes. A year ≥10000 or a
Postgres text timestamp with a `+00` offset would fail `DATE_RE`, but no producer emits those.

### Verified correct (no finding)

- **F, web transcript routes.**
  - The three frozen legacy copies are byte-identical to `origin/main` (executed `diff`: empty).
  - `normalizeJustification` is one function: web re-exports the one in `packages/access`.
  - `getActiveTeamRole` is the same `leftAt`/role read the routes used, and `lead_strict` keeps
    "no admin bypass".
  - The 404-vs-403 split re-read is the same team-existence disclosure legacy had. It is not new,
    and a TOCTOU only turns a 403 into a 404.
  - No combination is more permissive.
  - Matrix gap: there is no case with exactly 10 characters, or 1001 characters that trims to 1000.
    It is harmless, because the function is shared, but add them.
- **E1, family cap.**
  - Exchange takes the consent lock, then evicts token rows. Refresh takes the consent lock, then
    consumes its token row. `revokeAllForUser` and `disableClient` update consent before tokens.
  - `revokeFamily` (tokens, then consent) touches consent only when no other live family exists,
    which cannot coexist with an eviction at 10 or more. No new deadlock.
  - Eviction is LRU by last rotation and limited to the (user, client) pair, so a malicious client
    cannot evict another client's families.
  - `FOR NO KEY UPDATE` serialises all refreshes and exchanges per pair. That is acceptable.
- **E2, ingest `revokeAllForUser`.**
  - The bundle builds (executed).
  - Prisma 7 transaction handles do expose `$transaction`, so `inTx` takes the nested path. I
    executed this: it runs on the **same backend pid and txid** and rolls back with the outer
    transaction, so it is atomic.
  - The real `eraseUserRows` run deleted the user. The actor's `audit_log_context` rows cascaded
    away (0 left). Another actor's row about the user kept its context, with `target_user_id`
    nulled.
- **G.** The three consumers derive from one ordered `as const` array, in the same order as before.
  Every consumer uses `Set.has` or a spread. The `testTimeout` bump is benign.
- **H.** No released migration directory changed (the stat shows only two new directories). The
  checksums match `sha256sum`. The enum order is identical on fresh and upgraded databases (same
  md5). Re-applying either file is a no-op (NOTICE). `prisma migrate diff` reports "No difference
  detected".

## Verdict: SHIP WITH FIXES

Must fix before release, in order:

1. **M1:** count a server-minted id, not the caller's `X-Request-Id`, and add a test with a fixed
   header.
2. **M2:** make grants_request uniform for missing or deactivated target users (handle the audit FK
   and map P2003), or correct the claim. Have erasure revoke grants that target the erased user.
3. **M3:** give `/oauth/consent` and `/oauth/approve` the global CSP plus `frame-ancestors 'none'`,
   and flip the test to assert a superset.

Should fix: m1 (one audit shape for approve and deny), m4 (verbatim redirect display), m3 (/64
plus /48 tiers), m2 (count failed searches).
