# M26 adversarial review: MCP server core, tool catalogue and write tools

Scope: `apps/mcp/src/{server,tools,lib}/**`, `packages/schemas/src/mcp/**`, `apps/mcp/test/security/**`. I also read the parts of `packages/actions`, `packages/oauth/src/{confirmations,gc}.ts`, `apps/web/src/app/oauth/approve/page.tsx` and `apps/ingest/src/jobs/scheduler.ts` that these call. The branch is `claude/affectionate-brahmagupta-zu2r1k` (read-only). The PoC script is in the session scratchpad (`dedupe-poc.ts`), not in the repo.

## What was checked and holds

- **Pipeline order is enforced centrally** (`server/pipeline.ts:405-521, 572-619`). The order is: per-user call budget, static scopes (HTTP 403), input parse, facts, then `scopesFor`, then the role predicate or `resolveAccess`, then the admin-bypass scopes, then the class rate limit. An unprepared `tools/call`, or one whose tool name changed, is refused (`mcp-server.ts:166-170`). `defineTool` refuses three things: a write without `confirm`/`preview`, a target-dependent rule without `resolveAccess`, and an unmarked output string (`tools/registry.ts:108-138`). The registry refuses a meta that is not the catalogue object itself (`registry.ts:162`).
- **Confirmation tokens hold up.** A token is bound to the user, client, family, MCP session, tool and canonical-args hash (`packages/oauth/src/confirmations.ts:236-251`). It is consumed by a conditional `updateMany` inside the write transaction, so two parallel `confirm:true` calls serialise on the row and the second gets `confirmation_required`. Several bypasses fail:
  - `confirm:true` without a preview fails.
  - Replay fails.
  - Tampered arguments fail.
  - Smuggled keys such as `approved` fail, because zod strips them before hashing.
  - Mixing sessions or clients fails.
  - A tier-2 row with no `approved_at` fails.
  - A row approved at tier 1 whose live tier is now 2 fails (`lib/confirm.ts:161-174`).
- **Tier 2 cannot be satisfied by the client.** No elicitation or sampling code exists, and approval needs the web session of the same user (`approve/page.tsx:58-71`). An auto-accepting client gets nowhere.
- **Catalogue tiers are never weaker than the domain classifiers.** I compared `classifyAlertMutation` and `classifyJobMutation` with every `tierFor`/`scopesFor` branch. Absent facts fail closed to tier 2 (`schemas/mcp/tools/admin.ts:39-41`).
- **Self-escalation chains are refused before an approval is even requested:**
  - self org-role change, promotion to ORG_ADMIN, and changing a current ORG_ADMIN (`admin/roles.ts:74-89`);
  - self team-role change (`roles.ts:117-130`);
  - self-approval of a grant (`admin/grants.ts:83-86`);
  - generic webhooks, and re-arming a legacy webhook.
  
  Retention has a floor of 30 days and is tier 2.
- **The excluded capabilities are absent.** There is no hook-token minting, no email change, no approve-all, no URL-taking input, no sampling and no elicitation. The snapshot lists 63 tools.
- **Privacy filters match the web.**
  - Org aggregates call the same query functions as the `/org/*` pages, and the ones I sampled return counts and medians only.
  - Benchmarks for non-admins return medians.
  - `org_search_sessions` returns facets below ORG_ADMIN.
  - Transcript search is admin-only and limited to sessions shared with the org.
  - Team tools take `visibleIds` from `resolveTeamVisibility`.
  - The `lead_strict` transcript tool has no admin bypass.
  - Owner-private includes (`feedback`, `shares`) are dropped for other people's sessions (`org/session-detail.ts:40`).
- **The 404/403 split is consistent.** Malformed ids, missing rows and forbidden rows answer the same way.
- **Session and transport checks hold.** The Origin allow-list, the protocol pin, a binding mismatch rejecting only that request, the per-user session cap and the no-batch rule are all in place.
- **Fencing is applied by the pipeline to every result.** A random boundary is used, JSON escaping keeps values on one line, and `structuredContent` carries the same value with the same per-value marking.

## Findings

### F1 (major): the audit dedupe drops `VIEW_SESSION` rows for every member after the first

**Evidence.** `server/pipeline.ts:137-139` dedupes any `VIEW_SESSION` that has a `targetTeamId` and no `targetSessionId`, using the key `actor|jti|team:<teamId>` for one hour. That rule was meant only for the active-session poll. But `team_get_member`'s intent has the same shape, with `targetUserId` added (`tools/team/individual.ts:274-282`), and the key ignores `targetUserId`.

**PoC.** With the dedupe class in the scratchpad: a poll writes a row; then `team_get_member` for alice is SKIPPED, and for bob is SKIPPED. Even without the poll, alice is written and bob is skipped.

**Exploit.** A lead (or an admin holding `org:sessions`) calls `team_get_member` for every member within the hour and leaves one audit row. Every other member's `/me/settings/audit` shows nobody looked. If the first call was the poll, the one row names nobody. This defeats design 4.4: "MCP writes the identical rows so `/me/settings/audit` stays truthful".

**Fix.**
- Make dedupe an explicit property of the intent (`dedupe: 'transcript_page' | 'team_poll'`) set by the tool, instead of inferring it from the row's shape.
- Include `targetUserId` and the tool name in every key.
- Add a test that calls two audited "ind" reads with different targets on one `jti` and expects two rows. The current "audited reads" test opens a fresh session per scope set, so it cannot see this.

### F2 (major): alerting can be switched off at tier 1, which bypasses F18

**Evidence.** `SENSITIVE_JOBS` is only `judge-sessions` and `sweep-retention` (`schemas/mcp/tools/admin.ts:32`). `admin_update_job_config` and `admin_trigger_job` are therefore tier 1 for `evaluate-alerts`. That job is the only evaluator of `secret_exposure`, and the scheduler skips it when `enabled=false` (`apps/ingest/src/jobs/scheduler.ts:485-487`). In the same way, `admin_set_alert_channel_enabled{enabled:false}` is tier 1 (`admin.ts:280-282`), and so is acknowledging a `secret_exposure` event.

**Exploit.** A prompt-injected model holding only `admin:write` sends `admin_update_job_config{job:"evaluate-alerts", enabled:false}`. It previews, then confirms. There is no web approval, and every security rule goes silent until a human notices. Disabling every channel has the same effect. Design 4.2 makes "turning one off, silencing it" tier 2 precisely so that a human sits in this loop.

**Fix.**
- Add `evaluate-alerts` to the sensitive set, at least for disable and reschedule, and mirror this in `classifyJobMutation`.
- Make channel disable tier 2, at least when it would leave no enabled channel; the simplest rule is always.
- Make acknowledging an event of a security rule tier 2.
- Add catalogue-contract tests for these cases.

### F3 (major): the tier-2 approval page cannot tell an attacker's sink from the org's own

**Evidence.** `admin_add_alert_channel` shows the target through `maskTarget` (`admin/shared.ts:75-88`, `admin/channels.ts:89-96`). Every Slack webhook renders as `hooks.slack.com`, and an email renders as `*@domain`. The approval page renders only that stored summary.

**Exploit.** A transcript or PR title tells the admin's model to add `https://hooks.slack.com/services/T_ATTACKER/B.../secret`. The approval page reads `channel_type slack_webhook, target "hooks.slack.com", enabled true`, which is identical to a legitimate request. The human approval, the only control on this exfiltration path, is uninformed. Alert payloads then leave the organisation.

**Fix.**
- In the stored confirmation summary and on the approval page, show the Slack workspace and webhook ids (`T…/B…`), and mask only the final secret segment. Show the full email address. The summary is visible only to the same admin, who typed the value.
- Bind the summary to the exact normalised target. The args hash already does this.

### F4 (minor): `VIEW_TRANSCRIPT` dedupe ignores the tool and the justification

**Evidence.** `pipeline.ts:134-136` uses the key `actor|jti|session`.

**Effect.** An admin who is also a lead reads a session through `team_get_member_session_transcript`, or sees it in `org_search_transcripts`. Then, within the same token, they call `org_get_session_transcript` with a justification. The row that carries the justification, which is the accountability record for a non-opted-in admin read, is never written.

**Fix.** Include the tool and the access path in the key, and never dedupe an intent that carries a justification.

### F5 (minor): `assertTierHeld` checks the scope, not the approval

**Evidence.** `admin/shared.ts:51-55`.

**Effect.** It is described as defence in depth against a preview that was classified at the wrong tier. But a token that holds `admin:privilege` passes it while consuming a tier-1, unapproved confirmation. No current mismatch exists, because catalogue tiers are a superset of the domain's. The guard would not catch a future one.

**Fix.** Expose the consumed confirmation's tier on `ctx`, and throw when the domain's tier is greater than the tier that was approved.

### F6 (minor): shortening `windowDays` is not treated as loosening

**Evidence.** `isThresholdRaise` (`packages/actions/src/alerts.ts:45-71`) compares only budget and threshold keys.

**Effect.** `$100/30d → $100/1d` (or removing `windowDays`) is tier 1. The rule is not a security rule today, but the tier logic is wrong in the direction that matters.

**Fix.** Treat a smaller or missing window as a raise.

### F7 (minor): the "5 display-name changes per day" limit is about 5 per hour

**Evidence.** The limit counts consumed `oauth_confirmations` rows (`me/write/profile.ts:27-35`). Those rows are deleted 1 hour after they expire (`packages/oauth/src/gc.ts:42-46`, 5-minute TTL). The check also runs a count before the write without a lock, so it can race.

**Effect.** A steered model can rotate the display name roughly 100 times a day. The display name is the text that teammates and approvers see.

**Fix.** Count `PRIVACY`/profile audit rows, or keep a dedicated counter. Do not rely on GC'd rows.

### F8 (minor): output caps and transcript paging lose data, and the byte budget undercounts

**Evidence.**
- `capToBytes` halves the largest array and sets `next_cursor = null` (`server/output.ts:98-114`). On a transcript page, the dropped turns become unreachable from that cursor. Lowering `max_bytes` changes the args hash, so the cursor dies and the client must restart from turn 0.
- Escape-heavy text causes this regularly. Control characters become U+FFFD, which is 3 bytes, and quotes and backslashes are escaped to 2 bytes.
- The transcript limiter is charged with the `jsonBytes` of one copy (`pipeline.ts:615-617`). The wire carries `structuredContent` plus a fenced copy of the same JSON (`wireBytes` takes the max, not the sum; `output.ts:154-159`). The real egress is therefore about 2× to 6× the configured `MCP_RATE_TRANSCRIPT_BYTES_PER_10MIN_USER`.

**Fix.**
- Size transcript pages by serialised wire bytes inside the reader, so the cap never has to trim.
- When trimming is unavoidable, return a cursor at the first dropped turn rather than null.
- Charge the limiter with the bytes actually sent: the sum of both copies.

### F9 (minor): default-deny depends on labels, not content

**Evidence.**
- `idString()` (512 characters) and `labelString()` (200 characters) accept any text (`schemas/mcp/untrusted.ts:38-50`).
- `Cell` accepts `labelString` (`common.ts:109`).
- `toPanel` derives column keys and labels from query object keys (`org/shared.ts:138-166`).

**Effect.** I found no current path that puts recorded text there: `toCell` wraps every string, session ids are uuids, and event types are an enum at ingest. But one careless handler, or a query result keyed by a model or tool name, emits unfenced text that passes every schema-walk test.

**Fix.**
- Give `idString` and `labelString` a strict pattern (`^[A-Za-z0-9_.:\-~]+$` and the like).
- Remove `labelString` from `Cell`, and use `isoDateTime` for dates.
- Wrap derived panel keys in `untrusted`, or take them from a per-view allow-list.

### F10 (minor): approval page details

**Evidence and effect.**
- The DCR `client_name` is rendered raw, without quotes or truncation, next to an "Unverified" badge (`approve/page.tsx:104-107`). That is free text on the approval page, which design 4.3 forbids.
- `admin_approve_grants` previews show only grant ids and scope (`admin/grants.ts:87-99`). The human cannot see who would gain access, or to whom.

**Fix.** Quote and truncate the client name like the other untrusted values. Add the grantee and target logins (quoted and truncated) and the justification to the grant summary.

### F11 (minor): the before-image is recomputed without row locks

**Evidence.** `pipeline.ts:774-784` reads with plain selects. DESIGN 4.3 says "rows locked".

**Effect.** A concurrent writer between the before-image read and the domain update escapes the conflict check. The domain functions re-read, so the window is narrow. Combine this with REVIEW-access F1 (`FOR SHARE` in `adminWrite`).

**Fix.** Have `beforeImage` run `SELECT … FOR UPDATE` on the target row.

### F12 (minor): in-memory controls

**Evidence and effect.**
- The daily transcript-search cap, the 10-second poll gate, `AuditDedupe` and the limiter buckets are all per process and reset on restart. The limiter evicts its oldest buckets under a key flood (`lib/rate-limit.ts:90-110`).
- The per-user session cap is per user, not per client, so one rogue client of a user can evict that user's session holding an approved tier-2 confirmation (a self-DoS).

**Fix.** Document these limits, persist the daily cap, and key the session cap per `(user, client)`.

### F13 (minor): smaller items

- `grants_request` preview is an existence oracle for any session id, CI and eval runs included (`grants/index.ts:79-94`).
- `admin_get_settings` does not validate the cursor's `at` value (`admin/settings.ts:265`).
- Domain refusal messages echo caller input, such as the email in "No account found for …". That is model-authored, so the risk is low, but it is unfenced text inside error results.

## Test-suite assessment

- `test/security/fixtures.ts:9-12, 272-281` replaces every handler, preview and before-image, **and the real `resolveFacts`**, with probes, and runs on `FakeDb`. Consequences:
  - The matrix proves the pipeline's gates, but none of the real tier facts, the real before-images, or any Postgres locking or race.
  - The real facts logic is covered only in `test/tools/admin.test.ts`, which is also mocked.
  - No suite runs `consumeConfirmation` concurrently against Postgres for mcp. `packages/oauth/test/concurrency.db.test.ts` covers tokens only.
- The audited-reads test (`authz-matrix.test.ts:500-521`) checks that a row exists for one call per fresh session, so F1 passes by construction.
- There are no tests for `evaluate-alerts`, channel disable or event acknowledgement as security controls (F2), and none for wire bytes versus the transcript budget (F8).

## Verdict

**Approve with fixes.** The confirm/approve machinery itself is sound: I found no tier-2 bypass, no confirmation replay, and no self-escalation path. **F1–F3 must land before release.** F1 makes the audit log untruthful. F2 and F3 let a steered model, or a human approving blind, neutralise exactly the security controls that tier 2 exists to protect.

## Ordered fix list

1. **F1:** make dedupe an explicit intent flag and include `targetUserId` and the tool in the key. Add a multi-target test.
2. **F2:** make disabling or rescheduling `evaluate-alerts` tier 2, and also channel disable and acknowledging a security event. Update the domain classifiers and the contract tests.
3. **F3:** show the Slack `T/B` ids and the full email in the approval summary.
4. **F4:** never dedupe an intent that carries a justification. Include the tool and path in the transcript key.
5. **F5:** compare the domain tier with the consumed confirmation's tier.
6. **F11 with REVIEW-access F1:** lock before-image rows `FOR UPDATE`.
7. **F8:** size transcript pages by wire bytes, never null a cursor after trimming, and charge both copies.
8. **F10:** quote and truncate `client_name`, and add grantee and target to grant approvals.
9. **F6, F7:** treat a shorter window as a raise, and give the profile change limit a durable counter.
10. **F9:** add content patterns for `idString` and `labelString`, and remove `labelString` from `Cell`.
11. **F12, F13:** persist the daily cap, key the session cap per client, and fix the smaller items.
12. **Tests:** add a DB-gated suite for confirmation races and before-image conflicts, and test the real `resolveFacts` in the security matrix.
