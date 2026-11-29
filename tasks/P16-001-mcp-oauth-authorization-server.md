---
id: P16-001
title: MCP OAuth 2.1 authorization server (apps/mcp oauth + packages/oauth)
phase: 16
workstream: MCP
status: review
owner: claude
depends_on: [P1-014, P1-016]
blocks: [P16-002, P16-003, P16-004]
estimate: L
---

## Goal

Expose the observability data to MCP clients through an OAuth 2.1 authorization server
with public PKCE clients, dynamic registration, step-up scopes and refresh-family
rotation, with consent and approval UI in `apps/web`.

## Context

- Design: [`docs/mcp/DESIGN.md`](../docs/mcp/DESIGN.md) sections 1, 2 and 9.
- Implementation: `apps/mcp/src/oauth/`, `packages/oauth/`, `apps/web/src/app/oauth/`,
  `apps/web/src/app/me/settings/connections/`.
- Operator notes: [`docs/deploy/mcp.md`](../docs/deploy/mcp.md).

## Acceptance criteria

- [ ] Metadata, JWKS, register, authorize, token and revoke endpoints behave as in DESIGN 1.2.
- [ ] `localhost` redirect URIs are rejected; loopback IP literals are accepted.
- [ ] Refresh reuse outside the 30 s race window revokes the family; inside it issues a sibling.
- [ ] Tier-2 scopes are never remembered and carry the 8 h refresh cap.
- [ ] `apps/mcp/test/oauth` and `apps/mcp/test/security/oauth-flow.test.ts` pass.

## Implementation notes

Built and reviewed in the MCP branch; this task tracks review of that work.

## Files touched

- `apps/mcp/src/oauth/*`, `packages/oauth/src/*`, `apps/web/src/app/oauth/*`,
  `apps/web/src/app/me/settings/connections/*`, `packages/db/prisma/migrations/20261128000000_mcp_oauth/`

## Out of scope

- Client ID Metadata Documents (deferred to v1.1).
- Client secrets (public clients only).

## Verification

- `bun run --cwd apps/mcp test`
- `bun run --cwd packages/oauth test`
- `bun run check`
