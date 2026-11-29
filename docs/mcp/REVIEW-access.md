# M25 adversarial review: access extraction and web adapters

Reviewer scope: `packages/access/**`, `packages/actions/src/**`, `apps/web/src/lib/{roles,audit,web-action-ctx,session-compare-queries}.ts`, every web server action / route handler turned adapter (`admin/{access-grants,org-roles,team-roles,retention,alerts,jobs,model-policy}/actions.ts`, `me/sessions/[id]/actions.ts`, `me/settings/{privacy,profile}/actions.ts`, `api/me/delete`, `api/auth/token/revoke`), `api/auth/callback/route.ts` + `session-cookie.ts` (M02), `apps/ingest/src/lib/notify/*`.

Baseline: merge-base `27f3ddb` (pre-extraction web code), compared against branch HEAD `8d35e9d`.

## What was checked and holds

- **Access decisions vs the old `roles.ts`: no differences.** I ran a differential script (scratchpad only) over 144 cases: team exists or not × 4 OrgRoles × membership {none, left LEAD, MEMBER, LEAD, MAINTAINER} × need {lead, member}. It also covered `lead_strict` + `decideMemberTranscriptAccess` against the old member-transcript route rule, `resolveOrgAccess` for admin/viewer/grant_requester, and `resolveOrgSessionAccess`. There were **0 diffs**. The returned `role` (`membership?.roleInTeam ?? LEAD`) matches. `path: 'admin_bypass'` is set exactly when only the ORG_ADMIN rule grants access, including an admin who is an ordinary MEMBER of the team when the need is `lead`. `lead_strict` has no admin bypass.
- **Page-level 404 behaviour is unchanged.** `apps/web/src/lib/roles.ts` maps `not_found|forbidden` to `notFound()` and `unauthenticated` to `redirectToLogin()`, as before. The web transcript and org-session routes and pages were not touched in this diff, so the existing 403/404 split and the opt-in/justification logic are unchanged. MCP returns `not_found` for all of these cases, which is stricter and acceptable.
- **`writeAuditLog` is unchanged.** It has the same row shape, still never throws, still returns a boolean, and logs through `onError`.
- **Grants, org/team roles, retention and deletion write their audit row inside the same transaction as the data.** They re-read the actor's role with `FOR SHARE` (`lockActor`). For `setOrgRole`, the actor's role is checked against the locked admin set itself. Messages match the old ones, apart from the intended new refusals.
- **Every intended behaviour change is present.** Self-approval is refused, and `approveAllPending` skips the actor's own requests. Self team-role changes are refused, and self org-role changes are refused except a no-op. Grant hours are capped at 720. The last-admin guard runs under `FOR UPDATE ORDER BY id`. Privacy changes write `PRIVACY_POLICY_CHANGED`, and alert rules/channels write `ALERT_RULE_CHANGED` / `ALERT_CHANNEL_CHANGED`. Alert channels are SSRF-validated on add, on retarget and on re-enable. A share to a deactivated user is refused. The browser login enforces `GITHUB_ALLOWED_ORG` (fails closed) and `deactivatedAt`.
- **`sanitizeNext` blocks every bypass I tried.** Rejected: `//x`, `/\x`, `/%5Cx`, `/%255Cx`, `/%2F%2Fx`, tab/CR/LF (raw and encoded), C1 controls, U+2028/2029. `javascript:`, `https:` and `@host` cannot occur because the value must start with `/`. A final same-origin parse is the backstop. `/.//x` normalises to the same origin. The callback builds the redirect with `new URL(next, appOrigin)`.
- **`validateAlertTarget` handles every IP and URL form I tried.** WHATWG URL parsing canonicalises decimal, octal and hex IPv4 forms. IPv4-mapped, IPv4-compatible and IPv4-translated IPv6 addresses, NAT64, 6to4, Teredo, ULA, link-local, site-local and multicast are all classified. Also rejected: userinfo, any port other than 443, fragments, backslashes and control characters, trailing-dot hosts (normalised), internal suffixes, ambiguous numeric hosts, and the Slack path `/services/../x` (WHATWG normalises dot-segments, including `%2e%2e`). IDNA names are punycoded before they are resolved. Every resolved address must be public. Send-time revalidation runs, with `redirect: 'manual'`.

## Findings

### F1 (major): alert, job and model-policy writes skip the `FOR SHARE` live check

- **Evidence:** `packages/actions/src/live-admin.ts:15-26`. `assertLiveOrgAdmin` is a plain `findUnique`, used by `adminWrite` (`live-admin.ts:33-49`). That path covers every function in `alerts.ts`, `jobs.ts` and `model-policy.ts`.
- **Why it matters:** Grants, roles and retention use `lockActor` (`roles.ts:41-54`), which uses `FOR SHARE`. DESIGN 3.2 and REVIEW-design (line 90) require `FOR SHARE`. Without the lock, the role re-check does not serialise against a concurrent demotion.
- **Scenario:** Admin B saves an alert change. B's transaction reads `ORG_ADMIN`. Admin A's `setOrgRole` demotes B and commits. B's transaction then disables `secret_exposure`, or enables `judge-sessions`, and commits under a role B no longer holds. The window is small but real, and these are exactly the security-control writes that F18 tiers.
- **Fix:** Make `assertLiveOrgAdmin` the same `SELECT … FOR SHARE` as `lockActor`, or have `adminWrite` call `lockActor(tx, ctx, 'admin')`. Keep the plain read only for the pre-DNS-lookup gate. Remove the duplicate implementation.

### F2 (minor; fix before release): the self-approval denial is audited as `GRANT_REQUESTED`

- **Evidence:** `packages/actions/src/grants.ts:101-113`.
- **Impact:**
  - The permanent row says an admin *requested* access. It appears in the subject's `/me/settings/audit` feed as the raw enum, because `AuditTable` `ACTION_LABELS` has no entry for it, and it duplicates the real request row.
  - Any review or query that filters on `GRANT_REQUESTED` over-counts requests, and it misattributes a refusal as a fresh request.
  - The `AuditAction` enum is append-only, so rows written before a fix cannot be relabelled by enum. Only the justification prose tells them apart.
  - There is no security impact. The refusal itself is correct.
  - On MCP the row is lost whenever the tool then throws (all ids refused), because the outer transaction rolls back (`apps/mcp/src/tools/admin/grants.ts:61-75`). The comment there acknowledges this.
- **Fix:** Append `GRANT_APPROVAL_REFUSED` (or `GRANT_SELF_APPROVAL_REFUSED`) in a **new** Prisma migration directory (not init and not 0004; see `packages/db/AGENTS.md`). Use it here, add an `ACTION_LABELS` entry, and on MCP write the refusal with `writeAuditStrict` outside the rolled-back transaction, or make the tool return a result instead of throwing.

### F3 (minor): `setOrgRole` can deadlock with concurrent audit and grant inserts

- **Evidence:** `packages/actions/src/roles.ts:103-113`. `FOR UPDATE` on every active admin row conflicts with the `FOR KEY SHARE` that foreign-key checks take: `audit_log.actor_user_id`, `audit_log.target_user_id` and `access_grants.*_user_id` all reference `users`.
- **Scenario:**
  - Admin B's `approveGrant` holds `FOR SHARE` on B.
  - Admin A's `setOrgRole` locks the admins ordered by id. It takes A (A's id < B's id), then waits on B.
  - B's audit insert has `targetUserId` = A (a grant over an admin's sessions). It needs `FOR KEY SHARE` on A and waits on A's transaction.
  - Postgres detects the deadlock and aborts one side. The user sees "Something went wrong".
  - Separately, every best-effort `VIEW_SESSION` write by an admin blocks for the duration of any role change.
- **Fix:** Use `FOR NO KEY UPDATE` for both the admin set and the target row. That still serialises concurrent demotions (it conflicts with itself and with `FOR SHARE`) and is compatible with foreign-key checks.

### F4 (minor): the last-admin guard cannot fire on web

- **Evidence:** `roles.ts:108-136`.
- **Why:** The actor must be in the locked admin set, and the self-change ban means the target is never the actor. So `admins.filter(id !== target).length >= 1` always holds. That is safe, but the guard is dead code today and gives false confidence. It would only bite if `allowSelfRoleChange` were ever set to true, or if a deactivation path existed.
- **Real gap:** Deactivating the last admin is unguarded wherever deactivation is implemented.
- **Fix:** Keep the guard. Add a test that proves it fires under `allowSelfRoleChange: true`, and apply the same guard to any deactivation write.

### F5 (minor): DNS-rebinding race at send time

- **Evidence:** `apps/ingest/src/lib/notify/guard.ts:8-11,32-46`. `validateAlertTarget` resolves the name, then `fetch` resolves it again itself.
- **Scenario:** An org admin points a raw `webhook` (still allowed on web) at a TTL-0 rebinding name. The ingest server sends a blind POST, with a fixed JSON body, to an internal host on port 443. The status code is stored in `alert_delivery_log`, which the admin can read.
- **Related leak:** Rejection reasons echo internal resolutions (`resolves to a disallowed address (10.x.x.x)`) to the admin and into the delivery log. That makes them an internal-DNS oracle (`alert-target.ts:408`).
- **Fix:** Pin the connect to the validated addresses, using an undici/Bun dispatcher with a custom `lookup` that returns only `verdict.addresses`. Drop the address from user-visible reasons.

### F6 (minor): `sanitizeNext` stops decoding after 5 rounds and then accepts

- **Evidence:** `session-cookie.ts:38-47`.
- **Detail:** A value encoded 6 or more times (`/%2525252525 2F…`) leaves the loop still changing and is accepted. It is not exploitable today, because browsers do not decode a `Location` path repeatedly and the final origin check passes. But the function then does not fail closed.
- **Fix:** After the loop, return `null` if `decoded !== path`.

### F7 (minor): the "me" domain functions skip the in-transaction live check

- **Evidence:** `share.ts:201`, `revokeShare` `share.ts:278`, `feedback.ts:191`, `pr-link.ts:257,298`, `privacy.ts:49`, `profile.ts:130` and `cli-token.ts:335` never call `lockActor(tx, ctx, 'any')`.
- **Why it matters:** DESIGN 3.2 says the domain functions themselves re-check inside the transaction. Today web relies on `currentUser()` at request start, and MCP on the pipeline's `assertLiveInTx`. A user deactivated mid-request can still share a transcript. The window is small.
- **Fix:** Add `await lockActor(tx, ctx, 'any')` as the first statement in each.

### F8 (minor): ActionResult and UX drift

- **Silent clamp:** Approve accepts `hours=1000` and silently clamps it to 720, still saying "Grant approved." (`grants.ts:217-220`; `access-grants/page.tsx:62-75` has no `max`). Add `max={720}` and put the expiry in the success message.
- **No-op inconsistency:** A self team-role *no-op* is refused, whereas the org rule exempts no-ops (`packages/access/src/role-change.ts:83-94`). This is harmless but inconsistent.
- **Four copies of the context builder:** `webCtx` is hand-copied in `admin/alerts`, `admin/jobs`, `admin/model-policy` and `me/sessions/[id]`, plus inline builders in privacy, profile and token-revoke. They each map errors with their own `toResult`. Some include `requestId` and `webActionCtx` does not. The mapping already differs: shared `toActionResult` turns `not_found` into a 404, while the alerts and jobs `toResult` show an inline error. That is correct for those files, but the next adapter to pick up the shared helper will turn "Rule not found — refresh" into a 404 page. Consolidate on `webActionCtx` and give `toActionResult` an option to keep `not_found` inline.
- **Transaction timeout:** `linkSessionPR` / `unlinkSessionPR` now run `computePRRollup` inside the interactive transaction (`pr-link.ts:281,313`). A slow rollup can now hit Prisma's 5 s interactive-transaction default and fail the link, where before it always succeeded. Pass an explicit `timeout`.
- **Deactivated login:** The callback upserts `lastSeenAt` for a deactivated user before refusing the login (`callback/route.ts:84-103`), so the account looks recently active. Check `deactivatedAt` before writing.

### F9 (informational): web transcript routes still carry their own access rule

`api/team/[slug]/member/[login]/transcripts/[id]/route.ts` and the org transcript route did not adopt `decideMemberTranscriptAccess` / `decideOrgTranscriptContent`. Web behaviour is therefore unchanged, but the anti-drift goal of DESIGN 4.4 is only half met: MCP and web now evaluate the same rule in two places. A follow-up should switch the routes to the shared decisions while keeping web's 403/404 mapping.

No privacy-filter regressions, admin-bypass leaks, fail-open audits on the write paths, or web writes that bypass a domain function were found. The remaining direct Prisma writes in `apps/web/src/app` are the credential flows (login, device and logout), which are excluded by design.

## Verdict

**Approve with fixes.** The extraction preserves web access semantics (the differential found no mismatches) and implements every intended change. One major issue (F1) should land before MCP admin writes go live. F2 and F3 should land before release, because audit enum values are permanent.

## Ordered fix list

1. **F1:** make `adminWrite`'s live check `FOR SHARE` (reuse `lockActor`).
2. **F2:** add a dedicated refusal `AuditAction` in a new migration, label it in `AuditTable`, and stop losing the row on MCP.
3. **F3:** switch `setOrgRole` locks to `FOR NO KEY UPDATE`.
4. **F7:** add `lockActor(tx, ctx, 'any')` to the "me" domain functions.
5. **F5:** pin the ingest send connect to the validated IPs, and redact resolved addresses from reasons.
6. **F6:** make `sanitizeNext` fail closed when decoding has not converged.
7. **F8:** clamp the hours input in the UI with feedback, consolidate the web context and result mapping, set an explicit transaction timeout for PR link, and check deactivation before the callback upsert.
8. **F4, F9:** add a test that proves the last-admin guard fires; follow up on web adopting the shared transcript decisions.
