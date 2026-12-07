---
id: P16-004
title: MCP tool catalogue (63 tools), capability manifest, and operator/user docs
phase: 16
workstream: MCP
status: done
owner: claude
depends_on: [P16-002, P16-003]
blocks: []
estimate: L
---

## Goal

Expose the web capabilities as 63 catalogued tools with scopes, tiers and access rules,
prove completeness with a capability manifest and authorization matrix, and document the
service for users and operators.

## Context

- Design: [`docs/mcp/DESIGN.md`](../docs/mcp/DESIGN.md) sections 4, 5 and 6.
- Catalogue: `packages/schemas/src/mcp/tools/`. Surface snapshot:
  `apps/mcp/test/security/__snapshots__/tool-surface.txt`.
- Docs: [`docs/mcp/README.md`](../docs/mcp/README.md), [`docs/deploy/mcp.md`](../docs/deploy/mcp.md),
  [`apps/mcp/AGENTS.md`](../apps/mcp/AGENTS.md).

## Acceptance criteria

- [x] Every catalogued tool is registered and nothing else is (`catalogue-contract`).
- [x] Authorization matrix covers every tool x every principal profile.
- [x] Capability manifest maps every web server action and API route, or excludes it with a reason.
- [x] Hook-token minting and email change are not exposed.
- [x] User and operator docs describe the shipped behaviour and its known limitations.

## Implementation notes

Built in the MCP branch and hardened in the follow-up batch. `docs/mcp/DESIGN.md` section 11 lists what changed and every place the code differs from the original design.

> **Caveat (status `done`):** the MCP surface has known gaps, listed in [`docs/mcp/README.md`](../docs/mcp/README.md#known-limitations) and tracked as acceptance items in [`P16-005`](./P16-005-mcp-followups-and-known-gaps.md).

## Files touched

- `packages/schemas/src/mcp/tools/*`, `packages/schemas/src/mcp/capability-manifest.ts`,
  `apps/mcp/test/security/*`, `docs/mcp/README.md`, `docs/deploy/mcp.md`

## Out of scope

- Client ID Metadata Documents; Postgres-backed rate limiting; multi-replica sessions.

## Verification

- `bun run --cwd apps/mcp test`
- `bun run check`
