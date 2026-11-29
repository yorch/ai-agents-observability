---
id: P16-002
title: MCP server core, transport and tool pipeline (apps/mcp server + registry)
phase: 16
workstream: MCP
status: review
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

- [ ] Protocol versions pinned; JSON-RPC batches rejected; `MCP-Protocol-Version` enforced.
- [ ] Scope failure is HTTP 403 with challenge; role failure is a tool error.
- [ ] Session binding mismatch rejects the request only; the session survives.
- [ ] Output schemas default-deny free strings; fencing applies to text and `structuredContent`.
- [ ] Writes need a confirmation token; tier-2 writes need web approval.
- [ ] `apps/mcp/test/server` and `apps/mcp/test/security` pass.

## Implementation notes

Built and reviewed in the MCP branch; this task tracks review of that work.

## Files touched

- `apps/mcp/src/server/*`, `apps/mcp/src/tools/registry.ts`, `apps/mcp/src/tools/groups.ts`,
  `apps/mcp/src/auth/*`, `apps/mcp/src/lib/*`

## Out of scope

- URL-mode elicitation as a courtesy notice (not implemented; not a control).
- Multiple replicas (one replica by design).

## Verification

- `bun run --cwd apps/mcp test`
- `bun run check`
