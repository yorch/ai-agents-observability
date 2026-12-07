---
id: P16-005
title: MCP follow-ups and known gaps (after the v3.2.0 hardening batch)
phase: 16
workstream: MCP
status: ready
owner: null
depends_on: [P16-001, P16-002, P16-003, P16-004]
blocks: []
estimate: M
---

## Goal

Close or consciously accept the gaps that the MCP hardening batch (merged after v3.2.0,
PR #292) left open. Each acceptance item below is one gap, stated so that it can be verified
against the code. The user-facing list is in
[`docs/mcp/README.md`](../docs/mcp/README.md#known-limitations); the design-level account is
in [`docs/mcp/DESIGN.md`](../docs/mcp/DESIGN.md) section 11.

## Context

- The durable transcript-search cap and the display-name limit count audit rows; everything
  else in the MCP limiter is per process (`apps/mcp/src/lib/rate-limit.ts`).
- The hook (`apps/hook`) has no durable spool and no drop counter after its retry budget
  (`apps/hook/AGENTS.md`).
- Operator notes: [`docs/deploy/mcp.md`](../docs/deploy/mcp.md).

## Acceptance criteria

- [x] **Alert coverage for the new audit actions.** An alert rule (or an explicit decision
      recorded in `docs/deploy/mcp.md` that none is wanted) covers `MCP_STEPUP_DENIED` and
      `PROFILE_UPDATED`. Done: `mcp_stepup_denied_burst` (migration `0006`, evaluated from the last successful `evaluate-alerts` run with a 7-day cap, DB-tested) covers denials; no rule for
      `PROFILE_UPDATED` (already rate-limited), recorded in `docs/deploy/mcp.md`.
- [x] **Audit labels for OAuth actions.** `apps/web/src/components/me/AuditTable.tsx` gives
      `MCP_STEPUP_APPROVED`, `MCP_TOKEN_REVOKED`, `MCP_CONSENT_GRANTED` and
      `MCP_TOKEN_REUSE_DETECTED` friendly labels. Today they show internal names.
- [x] **Step-up audit context.** Done: both rows record bounded IP and user agent on `audit_log`. Decide whether approve and deny rows should carry the IP and
      user agent (`denyConfirmation` and the approve path in `apps/web/src/lib/oauth-consent.ts`
      currently record neither). If yes, add them and cover with a test; if no, record why.
- [x] **Durable general rate limits (or a documented decision not to).** The per-IP and
      per-user limiters in `apps/mcp/src/lib/rate-limit.ts` reset on restart and are per
      process. Either move them behind a durable `RateLimiter` implementation, or record in
      `docs/deploy/mcp.md` that the single replica and its restart behaviour are accepted.
- [x] **IPv6 /48 shared budgets.** Decide whether the /48 key for unauthenticated surfaces
      (`ipRateKey` in `apps/mcp/src/lib/rate-limit.ts`) should change, for example to /56 or
      per-address with a /48 ceiling, and measure the lockout risk. Update the README limitation
      to match the decision.
- [x] **DNS rebinding on alert webhook delivery.** `validateAlertTarget`
      (`packages/actions/src/alert-target.ts`) resolves the host, then the caller fetches it,
      which resolves it again. Pin the checked address for the request, or document a Bun
      limitation that prevents it and keep the residual risk listed.
      Done: `pinAlertTargets` + `guardedPost` connect to the IP literal with Host and
      `tls.serverName`; residual HTTPS_PROXY note in `docs/deploy/mcp.md`.
- [x] **Hook drop visibility.** The hook logs `hook.queue.enqueue_failed` when an event is
      dropped after its retry budget and keeps no count. Add a durable drop counter or a spool,
      or record the decision. (Hook item, tracked here because it was found in the same review.)
- [x] **Hook end-to-end suite stability.** `apps/hook/src/session-end.e2e.test.ts` is slow and
      can be flaky on small shared machines. Either stabilise it (CPU-starved runs in CI) or
      split the contention cases into a documented, separately run suite.
- [x] **Consent screen wording.** The consent screen shows only the host for `https` and
      loopback redirects (`redirectDisplayHost` in `packages/oauth/src/redirect.ts`). Decide
      whether the path should be shown, and update `docs/mcp/README.md` and DESIGN section 11
      to match.
- [x] **Stale config comment.** `apps/mcp/src/config.ts` still describes the statement timeout
      as a `DATABASE_URL` option; the code passes it as a pool option. Correct the comment.
- [x] **Docs follow the code.** After any item above lands, `docs/mcp/README.md`,
      `docs/deploy/mcp.md` and the `AGENTS.md` files it touches are updated in the same change.

## Implementation notes

Not started. Items are independent unless noted. The first two are the smallest and remove the
most visible surprises for operators and users.

## Files touched

- `apps/web/src/components/me/AuditTable.tsx`
- `apps/web/src/lib/oauth-consent.ts`
- `apps/mcp/src/lib/rate-limit.ts`, `apps/mcp/src/config.ts`
- `packages/actions/src/alert-target.ts`, `packages/oauth/src/redirect.ts`
- `apps/hook/src/lib/queue.ts`, `apps/hook/src/session-end.e2e.test.ts`
- `docs/mcp/README.md`, `docs/mcp/DESIGN.md`, `docs/deploy/mcp.md`

## Out of scope

- Client ID Metadata Documents (deferred to v1.1, as in `P16-001`).
- Reopening the strict refresh-rotation decision. It is a deliberate trade-off, documented in
  `docs/mcp/README.md`.

## Verification

- `bun run --cwd apps/mcp test`
- `bun run --cwd packages/oauth test`
- `bun run --cwd apps/hook test`
- `bun run check`
