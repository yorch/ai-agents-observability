---
id: P16-001
title: MCP OAuth 2.1 authorization server (apps/mcp oauth + packages/oauth)
phase: 16
workstream: MCP
status: done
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

- [x] Metadata, JWKS, register, authorize, token and revoke endpoints behave as in DESIGN 1.2.
- [x] `localhost` redirect URIs are rejected; loopback IP literals are accepted.
- [x] Refresh reuse revokes the family at any time, with no grace window and no sibling (strict rotation; amended from the original 30 s race window, see DESIGN section 11.3).
- [x] Tier-2 scopes are never remembered and carry the 8 h refresh cap.
- [x] `apps/mcp/test/oauth` and `apps/mcp/test/security/oauth-flow.test.ts` pass.

## Implementation notes

Built in the MCP branch and hardened in the follow-up batch. `docs/mcp/DESIGN.md` section 11 lists what changed and every place the code differs from the original design.

> **Caveat (status `done`):** the MCP surface has known gaps, listed in [`docs/mcp/README.md`](../docs/mcp/README.md#known-limitations) and tracked as acceptance items in [`P16-005`](./P16-005-mcp-followups-and-known-gaps.md).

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
