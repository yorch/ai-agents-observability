# packages/oauth — agent notes

> `CLAUDE.md` here is a symlink to this file. Edit `AGENTS.md`.
>
> **Root rules still apply.** Claude Code concatenates this file with the repo-root
> [`AGENTS.md`](../../AGENTS.md); some other agents load only the *nearest* file.
> The invariants most expensive to lose, restated here:
> - **No module state, no `process.env`, no Hono, no `Bun.*`.** Every function takes the
>   Prisma client (or a transaction handle) as an argument. Web (Node 24) and `apps/mcp`
>   both import it.
> - **Codes, refresh tokens and confirmations are single use, enforced by one atomic
>   statement**, and a replayed refresh token revokes the whole family at once (strict
>   rotation: no grace window, no siblings).
> - **Web never holds the MCP signing key.** Web mints authorization codes through this
>   package; only `apps/mcp` signs access tokens.

The OAuth 2.1 server functions behind `apps/mcp/src/oauth/*` (HTTP) and the consent and
approval routes in `apps/web`. The HTTP layer owns parsing, headers and rate limits; this
package owns the state machine and the database rows.

## What it owns

| Module | Owns |
|---|---|
| `clients.ts` | Registration validation and storage of public clients; `getEnabledClient`. |
| `redirect.ts` | The redirect-URI matcher: `https`, loopback over `http` (`127.0.0.1`, `[::1]`, `localhost`; port ignored at authorize time, but `localhost` must carry one; hosts never match each other), custom schemes registered exactly: reverse-DNS private-use schemes, or the closed `EDITOR_SCHEMES` list (`cursor`, `vscode`, `vscode-insiders`). `*.localhost` and `https://localhost` are rejected. `redirectDisplayHost` returns the host for `https` and loopback, and the full normalized URI for custom schemes (what the consent screen shows). `classifyRedirect` returns `https`, `loopback` or `custom`. |
| `authorize.ts` | Validation of `/oauth/authorize` parameters, and the pending request row (10 min TTL, `AUTH_REQUEST_TTL_MS`). |
| `consent.ts` | The pure remembered-consent rule. A stored consent only PRE-TICKS the screen (same client and redirect, within `CONSENT_MAX_AGE_MS` = 90 days of the explicit grant, never for `https` IP literals); the screen is never skipped. |
| `codes.ts` | Authorization codes: 256-bit, stored hashed, 60 s TTL (`AUTH_CODE_TTL_MS`), redeemed by one atomic `UPDATE ... WHERE consumed_at IS NULL AND expires_at > now() RETURNING`. PKCE S256 check. |
| `tokens.ts` | Mint and rotate. Access JWT claims (`iss`, `sub`, `aud`, `client_id`, `scope`, `fam`, `kind`, `jti`) with `TOKEN_LIFETIMES.accessTtlSeconds` = 600. Strict refresh rotation in one transaction (every row carries the family's `absoluteExpiresAt`). Also `verifyAccessToken`. |
| `revocation.ts` | Revoke a token or a whole family (`revokeFamilyRows`). `revokeFamily` takes the consent row lock first, like every mint, so a refresh in flight cannot leave a live row behind. |
| `confirmations.ts` | `OAuthConfirmation` rows for previews: consume (single use, bound to user, family, tool, args hash, session), approval flag. TTL 5 min tier 1, 10 min tier 2. |
| `crypto.ts` | Random tokens, `sha256Hex`, `constantTimeEqual`, `hashCanonicalArgs`. |
| `gc.ts` | Expired request, code and confirmation cleanup, old token rows, idle clients. Called from `apps/mcp/src/gc.ts`. |
| `db.ts` | `DbClient`/`DbOrTx`/`Tx` types, `inTx`, `writeAudit`, and the `McpAuditAction` union (`MCP_CONSENT_GRANTED`, `MCP_TOKEN_REVOKED`, `MCP_TOKEN_REUSE_DETECTED`, `MCP_STEPUP_APPROVED`; the enum value `MCP_TOKEN_REFRESH_RACE` still exists in the database but nothing writes it). `MCP_STEPUP_DENIED` is NOT in this union: `apps/web` (`denyConfirmation`) writes it in its own transaction, with the same row shape. |
| `errors.ts` | `OAuthError` carrying the RFC 6749 error codes the HTTP layer renders. |

It depends on `@ai-agents-observability/auth/server` (key pair types, JWT key helpers),
`db` (types and the client), `schemas` (scopes, lifetimes, tiers) and `jose`.

## Rules that matter

- **Bind everything.** A code is bound to `client_id`, `redirect_uri`, `code_challenge`,
  `resource`, `scope` and `user_id`, and the token endpoint re-checks all of them. A
  refresh token is bound to its client; the sibling rule only applies to the same client.
- **Reuse is a family revoke, immediately.** Strict rotation: presenting an already-used
  refresh token (any time, even after it expired, no grace window, no siblings) revokes
  every row in the family, writes the alert-grade `MCP_TOKEN_REUSE_DETECTED` row and
  answers `invalid_grant`; the revocation commits with the audit row. Two concurrent
  presentations of one token: one wins, the other is reuse and kills the family,
  the winner's child included. A client retrying a lost response with the same token
  revokes itself: that is the documented cost, clients must persist the new refresh token
  before using it. Presenting a token of an already-revoked family is a plain
  `invalid_grant` (no second alert). Deactivating a user: call `revokeAllForUser`. Kill a
  hostile client: `disableClient`.
- **Lifetimes are the lowest cap that applies.** Refresh families: 90 days absolute by
  default, 30 days when `GITHUB_ALLOWED_ORG` is set (membership is not re-checked later),
  8 hours when the family holds a tier-2 scope, and 30 days sliding
  (`refreshAbsoluteSeconds` in `packages/schemas/src/mcp/scopes.ts`).
- **Live families are capped per (user, client)**: `MAX_LIVE_FAMILIES_PER_USER_CLIENT` = 10.
  A code exchange that would create the 11th revokes the least recently rotated families
  first (`revokedReason` `family_cap`, one `MCP_TOKEN_REVOKED` audit row each, justification
  `family_cap`), in the same transaction as the mint. The consent row is taken
  `FOR NO KEY UPDATE` (not `FOR SHARE`) so concurrent exchanges for one pair serialise and
  cannot overshoot; it still blocks a concurrent consent revoke (M1).
- **Nonces are stored in plaintext, deliberately.** `OAuthAuthorizationRequest.consentNonce`
  and `OAuthConfirmation.approvalNonce` (tier 2) are 256-bit random values kept as-is in the
  database, because the consent and approval pages read them back to render the hidden form
  field, so they cannot be one-way hashed. They are compared in constant time, are bound to a
  single request or confirmation row, and are single use: the request is claimed by one
  atomic update, and `approvalNonce` is set to NULL when the approval lands. Codes and tokens
  are different: those are stored hashed. Anyone who can read the table can already act on the
  pending row, so treat these columns like the rest of the row (short TTL: 10 min and 5/10 min).
- **Custom redirect schemes are an allow-rule**: lowercase as written, reverse-DNS (letters,
  digits, hyphens, at least one dot, first char a letter, at most 64 chars) or one of the
  closed `EDITOR_SCHEMES` (`cursor`, `vscode`, `vscode-insiders`, shipped MCP clients). The
  deny-list stays as defence in depth. Whitespace, invisible and format characters anywhere
  are rejected.
- `revokeAllForUser` is also called by `apps/ingest` (`eraseUserRows`) on its transaction handle.
- **Downscope, never widen** on refresh.
- **Token verification** checks signature by `kid`, `alg`, `typ`, `iss`, `aud`, `kind`,
  `exp`/`nbf` (30 s skew), then one query for `jti`, family and user state. No cache.

## `configureQueries` and the database handle

`packages/oauth` does not configure a database. Callers pass `DbClient`. `apps/mcp`
passes the client from `packages/queries` (`getPrisma()`); web passes its own client
through the same accessor. Functions that need a transaction take `DbOrTx` and call
`inTx`, which uses `$transaction` when given a client and runs directly when given a
transaction.

## Web side

The consent and approval UI is in `apps/web` and calls this package:

- `apps/web/src/app/oauth/consent/` (`page.tsx`, `consent-form.tsx`, `decision/route.ts`):
  `prepareConsent` renders the screen. Approve and deny are native POSTs; the route checks
  `Origin` against the web origin, a single-use `consent_nonce` on the request row, and
  the current session, then calls this package to mint the code and redirect `303` to the
  client's `redirect_uri`.
- `apps/web/src/app/oauth/approve/` (`page.tsx`, `decision/route.ts`): the step-up
  approval for tier-2 writes. Sets `approved_at` on the confirmation. Never performs the
  write.
- `apps/web/src/app/me/settings/connections/`: lists token families and calls
  `revokeFamily`.
- `apps/web/src/lib/oauth-consent.ts`, `oauth-origin.ts`, `oauth-errors.ts`: thin adapters.
  `oauth-origin.ts` builds the public origin from `APP_BASE_URL` in production.

## Working here

- Changing a rule here changes both servers. Add the case to the matching test file
  (`redirect`, `consent`, `codes`, `tokens`, `confirmations`) and run the `apps/mcp` oauth
  suites.
- Keep `console` and request data out of this package: it throws `OAuthError` and lets the
  HTTP layer decide what to log.

## Tests

`vitest` in `src/*.test.ts` (run `bun run --cwd packages/oauth test`). Redirect matcher
corpus, PKCE S256 accept and reject, remembered-consent rules, code single use and reuse,
strict refresh rotation (immediate reuse, concurrent presentation, expired rotated token), downscope, tier-2 and
`GITHUB_ALLOWED_ORG` caps, confirmation consume (single use, wrong user, tool, args,
family, session, expiry, unapproved tier 2). HTTP-level flows are in `apps/mcp/test/oauth`
and `apps/mcp/test/security/oauth-flow.test.ts`.
