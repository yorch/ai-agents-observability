---
id: P16-004
title: MCP tool catalogue (63 tools), capability manifest, and operator/user docs
phase: 16
workstream: MCP
status: review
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

- [ ] Every catalogued tool is registered and nothing else is (`catalogue-contract`).
- [ ] Authorization matrix covers every tool x every principal profile.
- [ ] Capability manifest maps every web server action and API route, or excludes it with a reason.
- [ ] Hook-token minting and email change are not exposed.
- [ ] User and operator docs describe the shipped behaviour and its known limitations.

## Implementation notes

Built and reviewed in the MCP branch; this task tracks review of that work.

## Files touched

- `packages/schemas/src/mcp/tools/*`, `packages/schemas/src/mcp/capability-manifest.ts`,
  `apps/mcp/test/security/*`, `docs/mcp/README.md`, `docs/deploy/mcp.md`

## Out of scope

- Client ID Metadata Documents; Postgres-backed rate limiting; multi-replica sessions.

## Verification

- `bun run --cwd apps/mcp test`
- `bun run check`
