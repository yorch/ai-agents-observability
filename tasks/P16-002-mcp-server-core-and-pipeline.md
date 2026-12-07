---
id: P16-002
title: MCP server core, transport and tool pipeline (apps/mcp server + registry)
phase: 16
workstream: MCP
status: done
owner: claude
depends_on: [P16-001]
blocks: [P16-003]
estimate: L
---

## Goal

Serve the MCP protocol over Streamable HTTP at `/mcp` with bearer verification, session
binding, and a single tool pipeline that every tool passes through (scope, live role,
rate limit, confirmation, in-transaction re-check, audit, output fencing).

## Context

- Design: [`docs/mcp/DESIGN.md`](../docs/mcp/DESIGN.md) sections 1.2, 1.6, 4.3, 4.5 and 5.
- Implementation: `apps/mcp/src/server/`, `apps/mcp/src/tools/registry.ts`,
  `apps/mcp/src/auth/`, `apps/mcp/src/lib/`.
- Developer guide: [`apps/mcp/AGENTS.md`](../apps/mcp/AGENTS.md).

## Acceptance criteria

- [x] Protocol versions pinned; JSON-RPC batches rejected; `MCP-Protocol-Version` enforced.
- [x] Scope failure is HTTP 403 with challenge; role failure is a tool error.
- [x] Session binding mismatch rejects the request only; the session survives.
- [x] Output schemas default-deny free strings; fencing applies to text and `structuredContent`.
- [x] Writes need a confirmation token; tier-2 writes need web approval.
- [x] `apps/mcp/test/server` and `apps/mcp/test/security` pass.

## Implementation notes

Built in the MCP branch and hardened in the follow-up batch. `docs/mcp/DESIGN.md` section 11 lists what changed and every place the code differs from the original design.

> **Caveat (status `done`):** the MCP surface has known gaps, listed in [`docs/mcp/README.md`](../docs/mcp/README.md#known-limitations) and tracked as acceptance items in [`P16-005`](./P16-005-mcp-followups-and-known-gaps.md).

## Files touched

- `apps/mcp/src/server/*`, `apps/mcp/src/tools/registry.ts`, `apps/mcp/src/tools/groups.ts`,
  `apps/mcp/src/auth/*`, `apps/mcp/src/lib/*`

## Out of scope

- URL-mode elicitation as a courtesy notice (not implemented; not a control).
- Multiple replicas (one replica by design).

## Verification

- `bun run --cwd apps/mcp test`
- `bun run check`
