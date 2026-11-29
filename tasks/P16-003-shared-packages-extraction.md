---
id: P16-003
title: Extract shared queries, access, actions and schemas packages for web and MCP
phase: 16
workstream: MCP
status: review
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

- [ ] `packages/queries` does not import `actions`, `access`, `next/*`, `react`, or `Bun.*`.
- [ ] `run-kind` coverage scans all four roots; the baseline only shrinks.
- [ ] Web's existing test suite stays green through shims.
- [ ] Policy presets differ only where the design says (grant cap, retention floor, sinks, promotion).
- [ ] `bun run check` passes, including closure and wiring gates.

## Implementation notes

Built and reviewed in the MCP branch; this task tracks review of that work.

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
