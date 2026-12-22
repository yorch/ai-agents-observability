# packages/access — agent notes

> `CLAUDE.md` here is a symlink to this file. Edit `AGENTS.md`.
>
> **Root rules still apply.** Claude Code concatenates this file with the repo-root
> [`AGENTS.md`](../../AGENTS.md); some other agents load only the *nearest* file.
> The invariants most expensive to lose, restated here:
> - **Decisions are pure.** Functions take a `Principal`, a target and facts, and return
>   a `Decision`. No I/O, no `next/*`, no `Bun.*`, no reads of `process.env`.
> - **Only type imports from `db`.** The runtime does not depend on the database.
> - **Self-approval and self-role-change refusals are decided here**, so web and `apps/mcp`
>   cannot drift.

The authorization decisions shared by `apps/web` and `apps/mcp`: who may see which
user, which team, which grant, which role change. Callers pass in what they have
(principal, role facts, grant rows) and get back a decision plus the audit intent it
implies. The database read that supplies those facts happens in the caller.

## What it owns

- **`principal.ts`**: `Principal` and `Channel` (`web` or `mcp`, with `clientId`, `jti`,
  `family`, scopes for MCP), `RequestMeta`.
- **`org.ts`**: org-level rules (`viewer`, `requester`, `admin`, `isOrgAdmin`,
  `canViewIndividuals` and similar). Role predicates by `OrgRole`.
- **`team.ts`**: team-level rules. `lead` (active LEAD or MAINTAINER, or ORG_ADMIN bypass),
  `lead_strict` (LEAD or MAINTAINER only, no admin bypass), and the `path` the decision
  took (`admin_bypass` etc.).
- **`grant.ts`**: access-grant decisions (request, approve, revoke, expiry).
- **`person-label.ts`**: `personLabel`, the ONE way to name a person in text: GitHub login,
  else display name, else email. Do not write a local fallback chain.
- **`role-change.ts`**: `decideOrgRoleChange` / `decideTeamRoleChange`. Policy flags
  (`allowOrgAdminPromotion`, `allowSelfRoleChange`) are inputs. MCP passes
  `allowOrgAdminPromotion: false` and cannot change an ORG_ADMIN target's role.
- **`scope.ts`**: which decision path applies for a scope or channel.
- **`client-ip.ts`**: `resolveClientIp(headers, trustedProxyCount, peer?)`, the ONE
  `TRUSTED_PROXY_COUNT` derivation (Nth `X-Forwarded-For` entry from the right; peer for a
  count of 0 or an unusable header; never `X-Real-IP`; the result is a valid IP or null).
  Web, ingest and `apps/mcp` all call it; do not write a second one.
- **`audit.ts`**: `AuditIntent` (the audit row a decision implies) and the writer that
  takes the client as an argument. Decisions return intents; callers write them, so web
  and MCP write the same rows.

## Decision shape

A decision carries `allowed`, a reason code, the `path` it took (for example
`admin_bypass`), and the `audit` intents to write. The `path` drives extra scope checks in
`apps/mcp` (admin-bypass individual team reads also require `org:sessions`).
`resolveAccess` in `apps/mcp` calls these functions with facts loaded from the database.

## Rules to keep

- A new role or channel is a new branch in the decision function **and** a test row in
  `test/access.test.ts`. A decision table covers every role x team role x grant combination
  that can occur.
- Team visibility comes from `resolveTeamVisibility`/`orgVisibleUserIds` in
  `packages/queries`, never from an input list. Access decides *whether*, queries decide
  *which users*.
- Never import from `packages/queries` or `packages/actions` (the direction is
  `access` <- `actions` <- callers; `queries` does not import `access` either).
- Do not add `process.env` or any Bun-only API. `check-workspace-wiring` enforces the
  latter for this package.

## Tests

`vitest` in `test/access.test.ts` and `test/audit.test.ts`. Run with
`bun run --cwd packages/access test`.
