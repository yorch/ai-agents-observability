# packages/actions — agent notes

> `CLAUDE.md` here is a symlink to this file. Edit `AGENTS.md`.
>
> **Root rules still apply.** Claude Code concatenates this file with the repo-root
> [`AGENTS.md`](../../AGENTS.md); some other agents load only the *nearest* file.
> The invariants most expensive to lose, restated here:
> - **Audit is written inside the same transaction as the change.** A change without its
>   audit row is a bug, not a degraded mode.
> - **The actor's role is re-read inside the transaction** (`FOR NO KEY UPDATE`, never `FOR SHARE`: two SHARE holders that both upgrade deadlock). A role carried
>   in from a preview or a token is never trusted for a write.
> - **Only `queries` may be imported from the read side, and nothing here may import
>   `apps/*`, `next/*` or `Bun.*`.** `apps/mcp` and web both call these functions.

The write side of the domain: every state change that web server actions and `apps/mcp`
tools perform (grants, roles, alert rules and channels, privacy, retention, model policy,
jobs, profile, feedback, PR links, CLI tokens, deletion requests, projections). Each
function is `(ctx, input) -> ActionOutcome`.

## What it owns

- **`ctx.ts`**: `ActionCtx` = `{ db, allRunsDb(reason), actor, meta, now, policy }`.
  `ActorRef` carries **only** `{ userId, channel }`. No role goes in.
- **`errors.ts`**: `ActionError` codes and the `ActionOutcome` shape. Messages are fixed
  text from our code.
- **`roles.ts`**: org and team role changes. Actor re-read under `FOR NO KEY UPDATE` (`lockActor`; org admins take the ordered admin-set lock `lockActiveAdmins`, by id); the last-admin
  guard runs over locked rows (`FOR NO KEY UPDATE`, which still serialises concurrent
  demotions and does not block FK inserts). An admin with a pending deletion request does not count as
  remaining. The rule is `packages/db/src/org-admins.ts`, so `scripts/create-password-user.ts` can use it too.
- **`live-admin.ts`**: the live admin check for a write (`adminWrite`) and its audit row.
- **`alert-target.ts`**: `validateAlertTarget(type, value)`. Requires https, no
  userinfo, and resolves the host and refuses non-public addresses. Used by web and by
  the MCP `admin_add_alert_channel` path. Ingest re-validates at send time and pins the connect (`alert-pin.ts`).
- **`grant-target.ts`**: turns the email, login or id a requester typed into a target, with the
  same answer when nobody matches. The target id must not reach the requester before approval
  (`namesGrantTarget`).
- **`grants.ts`, `privacy.ts`, `share.ts`, `retention.ts`, `alerts.ts`, `jobs.ts`,
  `model-policy.ts`, `feedback.ts`, `pr-link.ts`, `cli-token.ts`,
  `deletion.ts`**: one module per domain area.
- **`profile.ts`**: `updateProfile` (display name only: email has no self-service edit on any
  channel, because nothing would verify it and shares resolve recipients by it). It audits
  `PROFILE_UPDATED` in the same transaction, recording WHICH fields changed and never their
  values. A save that changes nothing writes no row. On the MCP channel a display-name change
  is limited to `PROFILE_CHANGES_PER_DAY` (5) per rolling 24 h. The limit counts the MCP-context
  `PROFILE_UPDATED` rows after the actor-row lock, so it survives restarts and concurrent calls
  cannot both pass at 4/5. The MCP tool reports a no-op as `conflict` (it writes nothing).
- **`share.ts` / `grants.ts`**: an owner can revoke only shares they made (`grantedByUserId` is
  them). An admin-approved investigation grant is visible to the owner and refused with
  `policy_denied`. The audit row of a requested or approved grant names the owner of the data as
  `targetUserId`; a share names its recipient. `listOwnAuditLog` in `packages/queries` shows the
  owner both. Text written into `justification` names people with `auditUserRef(id)`, never by
  email or login, so erasing an account leaves nothing behind in other people's rows.
- **`share.ts` `lookupShareRecipient`**: the web's confirm step before a share. It must not become a
  quieter way to probe for accounts than sharing is, so a hit writes a `GRANT_REQUESTED` row and
  there are `SHARE_LOOKUPS_PER_DAY` (30) a day. `shareSession` takes the confirmed `recipientId`.
- **No audit row**: `feedback.ts` and `pr-link.ts` write only the actor's own annotations and have
  no `AuditAction`. Every other write here audits inside its transaction.
- **`projections.ts`**: `registerProjections`. This is a **write** (insert-on-render) and
  is called only from web page renders. MCP read tools never call it.

It depends on `access` (decisions), `queries` (scores and projection reads), `db`
(types and the client) and `schemas`. Nothing here imports `queries` *back*.

## Policy: one shape, two presets

`ActionPolicy` fields are fixed where the user decided them:

| Field | Web (`webActionPolicy()`) | MCP (`mcpActionPolicy()`, in `apps/mcp/src/server/pipeline.ts`) |
|---|---|---|
| `allowSelfApproval` | `false` | `false` (type-fixed) |
| `allowSelfRoleChange` | `false` | `false` |
| `allowOrgAdminPromotion` | `true` | `false` |
| `maxGrantHours` | `720` | `720` |
| `minRetentionDays` | `1` | `30` |
| `allowedAlertSinks` | `email`, `slack_webhook`, `webhook` | `email`, `slack_webhook` (no generic webhook) |

Self-approval is refused on both channels. `approveAllPending` is not exposed on MCP,
and on web it skips the actor's own pending requests.

## The `ActionCtx` / in-tx audit / live re-check pattern

Every write function follows the same shape:

1. Open `ctx.db.$transaction`.
2. Re-read the actor (`FOR NO KEY UPDATE`, first; for org admins the admin rows locked in id order via `lockActiveAdmins`) and the target rows (locked, in a stable `id` order when iterating, e.g. `approveAllPending`). `inTransaction` retries the whole transaction once on 40P01 / 40001 / P2034 (`withTxRetry`). Confirm the actor is still
   active and still holds the role the decision needs. A demotion between preview and
   write is refused.
3. Make the change.
4. Write the audit row(s) in the same transaction. Failure rolls back the change.
5. Return an `ActionOutcome`; the caller maps errors with `ACTION_ERROR_TO_TOOL_ERROR`
   in `apps/mcp` or the web equivalent.

Callers never pass a role in. `assertLiveInTx` in `apps/mcp/src/auth/live.ts` does the same
re-verification for the token and family on the MCP side before the action runs.

## Working here

- New write: a function here, the decision in `access`, an audit action in
  `packages/db` (new `AuditAction` values go in a new migration directory, see
  `packages/db/AGENTS.md`), tests against a fake DB asserting the audit row shares the
  transaction and that a demotion between preview and write is refused.
- `validateAlertTarget` is security code. Changes need the corpus tests (metadata IPs,
  decimal/hex/octal IPs, IPv4-mapped IPv6, `localhost`, credentials in URLs).
- **Rebinding.** `alert-pin.ts` (`pinAlertTargets`) turns the validated URL and its
  addresses into IP-literal requests (original `Host`, `tls.serverName`). Every delivery
  must go through it (today only `apps/ingest/src/lib/notify/guard.ts`); a new sender that
  calls `fetch(verdict.value)` reintroduces the second lookup. Residual risk (HTTPS_PROXY)
  is in `docs/deploy/mcp.md`. The pin fails closed: all addresses are classified before the
  3-attempt cap, and an address the URL cannot carry (the `hostname` setter silently ignores
  zone-id literals) refuses the delivery instead of leaving the unpinned hostname. The sender
  may fall back to the next pinned address only on pre-send failures (connect/TLS), never
  after the body may have been written (`failedBeforeSend` in `guard.ts`).

## Tests

`vitest` in `src/*.test.ts` and `test/` (run `bun run --cwd packages/actions test`).
Cover: audit in the same transaction, in-tx role re-check, self-approval refusal on both
policy presets, the grant cap, last-admin under concurrent demotions, ORG_ADMIN promotion
blocked on MCP, retention floor, and the alert-target corpus.
