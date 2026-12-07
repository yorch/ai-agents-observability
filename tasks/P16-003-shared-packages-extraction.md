---
id: P16-003
title: Extract shared queries, access, actions and schemas packages for web and MCP
phase: 16
workstream: MCP
status: done
owner: claude
depends_on: [P16-001]
blocks: []
estimate: XL
---

## Goal

Move the read, decision and write logic that web used inline into `packages/queries`,
`packages/access`, `packages/actions` and `packages/schemas/src/mcp`, so `apps/web` and
`apps/mcp` run the same code, with web shims keeping its import paths.

## Context

- Design: [`docs/mcp/DESIGN.md`](../docs/mcp/DESIGN.md) section 3 (extraction steps) and section 4.4.
- Implementation: `packages/queries`, `packages/access`, `packages/actions`,
  `packages/schemas/src/mcp/`, `apps/web/src/lib/*` shims.
- Gates: `scripts/check-package-closure.ts` and `scripts/check-workspace-wiring.ts`.

## Acceptance criteria

- [x] `packages/queries` does not import `actions`, `access`, `next/*`, `react`, or `Bun.*`.
- [x] `run-kind` coverage scans all four roots; the baseline only shrinks.
- [x] Web's existing test suite stays green through shims.
- [x] Policy presets differ only where the design says (grant cap, retention floor, sinks, promotion).
- [x] `bun run check` passes, including closure and wiring gates.

## Implementation notes

Built in the MCP branch and hardened in the follow-up batch. `docs/mcp/DESIGN.md` section 11 lists what changed and every place the code differs from the original design.

> **Caveat (status `done`):** the MCP surface has known gaps, listed in [`docs/mcp/README.md`](../docs/mcp/README.md#known-limitations) and tracked as acceptance items in [`P16-005`](./P16-005-mcp-followups-and-known-gaps.md).

## Files touched

- `packages/queries/*`, `packages/access/*`, `packages/actions/*`,
  `packages/schemas/src/mcp/*`, `apps/web/src/lib/*` (shims)

## Out of scope

- Reconciling the two weekly digest implementations.

## Verification

- `bun run check`
- `bun run typecheck`
- `bun run build`
- `bun run test`
