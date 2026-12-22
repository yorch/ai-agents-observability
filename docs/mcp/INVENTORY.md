# MCP server inventory (`apps/mcp` groundwork)

Read-only research, repo state at time of writing. All paths relative to repo root; `web/` = `apps/web/src`. Line numbers are from the working tree and will drift.
Goal: an OAuth 2.1 MCP server exposing everything a user can do in the web app, gated by role.

---

## 1. Auth internals

### 1.1 Roles and enums (`packages/db/prisma/schema.prisma`)

| Enum | Line | Values (complete) |
|---|---|---|
| `OrgRole` | 86 | `MEMBER` (default), `ORG_ADMIN`, `VIEWER_AGGREGATE`, `INVESTIGATOR` |
| `TeamRole` | 80 | `MEMBER`, `LEAD`, `MAINTAINER` |
| `AuthTokenKind` | 74 | `ACCESS`, `REFRESH`, `HOOK` (no OAuth/MCP kind, no scope column) |
| `GrantScope` | 69 | `USER_SESSIONS`, `SINGLE_SESSION` |
| `AuditAction` | 36 | `VIEW_SESSION, VIEW_TRANSCRIPT, EXPORT_TEAM, EXPORT_ORG, ADMIN_IMPERSONATE, DELETE_REQUEST, HOOK_TOKEN_ISSUED, ROLE_GRANT, RETENTION_OVERRIDE_CHANGED, GRANT_REQUESTED, GRANT_APPROVED, GRANT_REVOKED, ALERT_ACKNOWLEDGED, ALERT_SILENCED, JUDGE_READ_TRANSCRIPT, MODEL_POLICY_CHANGED, HOOK_TOKEN_REVOKED, ADMIN_JOB_TRIGGERED, ADMIN_JOB_CONFIG_CHANGED` |
| `RunKind` | 735 | `INTERACTIVE`, `CI`, `EVAL` |

Effective role semantics (`web/lib/roles.ts`):

| Guard | Line | Passes when | On fail |
|---|---|---|---|
| `requireOrgAdmin()` | 105 | `user.orgRole === ORG_ADMIN` | `notFound()` (404) |
| `requireOrgViewer()` | 120 | `orgRole !== MEMBER` (ORG_ADMIN, VIEWER_AGGREGATE, INVESTIGATOR) | `notFound()` |
| `requireGrantRequester()` | 158 | `canRequestGrants`: ORG_ADMIN or INVESTIGATOR | `notFound()` |
| `requireTeamLead(slug)` | 69 | active `TeamMember` with role in `LEAD_ROLES=[LEAD,MAINTAINER]` (line 16), **or `ORG_ADMIN` with no membership at all** (lines 55-56) | `notFound()` |
| `requireTeamMember(slug)` | 77 | any active membership (or ORG_ADMIN). **Exported but unused anywhere** | `notFound()` |
| `canViewIndividuals(role)` | 135 | `ORG_ADMIN` only (standing individual access) | bool |
| `resolveOrgSessionAccess(user,{ownerUserId,sessionId})` | 206 | `'admin'` if ORG_ADMIN; `'grant'` if ANY user (even MEMBER) has an active, scope-covering `AccessGrant`; else `null` | caller maps to 404/403 |
| `hasActiveGrant(db,target)` | 178 | grant approved (`grantedAt != null`), `expiresAt > now`, `revokedAt == null`, scope covered by `grantCovers` (`web/lib/grant-policy.ts`) | bool |
| `getTeamRole(userId,teamId)` | 85 | pure lookup | `TeamRole\|null` |

Caveats for MCP: every guard is built on `next/navigation` `notFound()`/`redirect()` and `next/headers` cookies; they throw Next control-flow errors. They cannot be called from `apps/mcp` as-is. Role is read live from `users.org_role` / `team_members` on every request, never from the JWT, so role changes and deactivation take effect immediately (keep that property in the MCP server).

Per-team lead check is duplicated inline (not via `requireTeamLead`) in `api/team/[slug]/member/[login]/transcripts/[id]/route.ts:15,47` and `api/team/[slug]/sessions/stream/route.ts:56-60`. The transcript route differs: it does **not** grant the ORG_ADMIN bypass (membership required), while the stream route does.

### 1.2 Prisma models in the auth path

| Model | Schema line | Fields that matter |
|---|---|---|
| `User` | 130 | `id uuid`, `githubLogin?`, `githubId BigInt?` (unique), `email?` (unique), `passwordHash?` (scrypt), `displayName?`, `orgRole`, `primaryTeamId?`, `lastSeenAt?`, `deactivatedAt?` |
| `AuthToken` | 193 | `id`, `userId`, `tokenHash` (sha256 hex, indexed), `kind`, `expiresAt?`, `revokedAt?`, `createdAt`. **No `scope`, `clientId`, `audience`, `familyId`, `lastUsedAt`, `name`** |
| `TeamMember` | 158 | PK `(teamId,userId)`, `roleInTeam`, `leftAt?` (soft delete; active == `leftAt IS NULL`) |
| `VisibilityPolicy` | 211 | `shareMetadataWithTeam` (def true), `shareMetadataWithOrg` (true), `shareTranscriptsWithTeam` (false), `shareTranscriptsWithOrg` (false), `allowJudgeAnalysis` (false). Row auto-created at login by `web/lib/ensure-visibility-policy.ts` |
| `AccessGrant` | 634 | `granteeUserId`, `targetUserId?`, `targetSessionId?`, `scope`, `justification`, `grantedByUserId?`, `requestedAt`, `grantedAt?`, `expiresAt?`, `revokedAt?` |
| `AuditLog` | 230 | `id BigInt`, `ts`, `actorUserId?`, `action`, `targetUserId?`, `targetSessionId?`, `targetTeamId?`, `justification?`, `ip?`, `userAgent?`. Indexed `(targetUserId,ts desc)`, `(actorUserId,ts desc)` |
| `DeletionRequest` | 565 | `userId`, `requestedAt`, `processedAt?`, `reason?` |

### 1.3 Token issuance and verification (`packages/auth/src`)

| Item | Where | Detail |
|---|---|---|
| Access token | `tokens.ts:53 issueAccessToken` | JWT, **EdDSA (Ed25519)** via `jose`. Claims: `kind:'ACCESS'`, `sub=userId`, `iat`, `exp`, `jti` (random UUID). TTL **8h** (`tokens.ts:10`). **No `iss`, `aud`, `scope`, `client_id`, `kid`**. Stateless: never stored in `auth_tokens`, cannot be revoked individually |
| Access verify | `tokens.ts:69 verifyAccessToken` | `jwtVerify` with `algorithms:['EdDSA']`, checks `kind==='ACCESS'` and `sub` string. Returns `{kind,userId}`. Does **not** check `deactivatedAt`; that is done by `currentUser()` |
| Refresh token | `tokens.ts:104 issueRefreshToken` | Opaque `cct_` + 32 base32 chars (20 random bytes), only sha256 stored. TTL **90d**. Rotated on use: `rotateRefreshToken` (`tokens.ts:156`) runs in a transaction, `updateMany revokedAt` guarded by `revokedAt:null` (count 0 => "already rotated"), issues new refresh + new access. Rejects `HOOK` kind explicitly (`tokens.ts:165-167`). No reuse-detection / family revocation (a replayed rotated token just fails; the new descendant is not revoked) |
| Hook / personal API token | `tokens.ts:108 issueHookToken` | Opaque `cct_...`, kind `HOOK`, TTL default **365d**, overridable by `HOOK_TOKEN_TTL_DAYS` (`web/lib/config.ts:16`, 1..3650). Used by CLI `aiot` for `apps/ingest` `/v1/*` |
| Opaque verify | `tokens.ts:122 verifyOpaqueToken` | prefix `cct_`, sha256 lookup, revoked/expired/kind checks |
| Revoke | `tokens.ts:149 revokeToken` | sets `revokedAt` |
| Hashing | `tokens.ts:41 hashToken` | unsalted sha256 hex (fine for 160-bit random tokens) |
| Keys | `keys.ts` | `JWT_ED25519_PRIVATE_KEY` (PKCS8 PEM) / `JWT_ED25519_PUBLIC_KEY` (SPKI PEM), `\n`-escaped single line, lazily imported + cached at module level. Generated by `gen-keys.ts` (`bun run gen:keys`, writes `.env`). **No JWKS endpoint, no `kid`, no key rotation, no `/.well-known/*` anywhere in the repo** (grep confirmed). Keys are wired only into `web` (`docker-compose.app.yml:83-84`, `deploy/helm/.../templates/web.yaml:66-75`); ingest/github-app never see them |
| Password | `password.ts` | scrypt N=65536 r=8 p=1, 32-byte key, `$scrypt$N=..,r=..,p=..$salt$key`. `timingSafeEqual`. Passwords can only be created by `scripts/create-password-user.ts` and `packages/db/src/seed.ts`; no web UI sets one |
| Identity provider | `provider.ts`, `github-provider.ts`, `noop-provider.ts` | `IdentityProvider` interface (`startAuthorize/completeAuthorize/fetchTeams`). GitHub scopes `read:user read:org user:email`. State = 32 random bytes hex |
| GitHub device flow | `device-code.ts` | thin proxy to GitHub `/login/device/code` and `/login/oauth/access_token` (`urn:ietf:params:oauth:grant-type:device_code`). **The device code is GitHub's, not ours**: the server stores nothing |

### 1.4 Endpoints and flows (`web/app/api/auth/*`)

| Route | Method | File | Behaviour | Auth / limits |
|---|---|---|---|---|
| `/api/auth/login` | GET | `login/route.ts:20` | `?next=` sanitised (`sanitizeNext`, rejects `//`, absolute); sets `cc_oauth_state` (sha256 of state) + `cc_oauth_next` cookies (10 min, path `/api/auth/callback`); 302 to GitHub | public |
| `/api/auth/callback` | GET | `callback/route.ts:31` | verifies state cookie vs `hashState(state)`; `completeAuthorize`; **upsert User by `githubId`** (create sets no role => MEMBER); `ensureVisibilityPolicy`; best-effort `syncLoginTeams` (`web/lib/sync-login-teams.ts`); issues access+refresh; sets cookies; 302 to `next ?? /me`. **Does not check `deactivatedAt`** (only `currentUser()` does) and does **not** enforce `GITHUB_ALLOWED_ORG` (only device flow does) | public; no rate limit |
| `/api/auth/password` | POST | `password/route.ts:46` | email+password; same limiter; dummy-hash timing equalisation; issues access+refresh cookies | `login-rate-limit.ts` |
| `/api/auth/refresh` | POST | `refresh/route.ts:10` | reads `cc_refresh` cookie (path-scoped to `/api/auth/refresh`), `rotateRefreshToken`, resets cookies, 204 | cookie |
| `/api/auth/logout` | POST | `logout/route.ts:11` | revokes **all** the user's non-revoked `REFRESH` tokens (not `HOOK`), clears cookies | cookie |
| `/api/auth/device/start` | POST | `device/start/route.ts:9` | proxies GitHub device start; 503 if no client id | public |
| `/api/auth/device/poll` | POST | `device/poll/route.ts:34` | polls GitHub with client secret; per-`device_code` 5s in-memory throttle; on success calls GitHub API for user, optional `GITHUB_ALLOWED_ORG` membership gate (lines 83-99), upserts user, `ensureVisibilityPolicy`, **mints HOOK token** (365d), writes `HOOK_TOKEN_ISSUED` audit row directly via `db.auditLog.create` (line 120) | public; in-process throttle only |
| `/api/auth/token` | POST | `token/route.ts:40` | email+password => HOOK token for CLI; same limiter; audit `HOOK_TOKEN_ISSUED` (line 97) | `login-rate-limit.ts` |
| `/api/auth/tokens` | GET | `tokens/route.ts:7` | list caller's HOOK tokens (id, createdAt, expiresAt, revokedAt) | `currentUser()` |
| `/api/auth/token/revoke` | POST | `token/revoke/route.ts:16` | body `{tokenId uuid}`; ownership + HOOK kind check; 404/409; `revokeToken` + audit `HOOK_TOKEN_REVOKED` | `currentUser()` |

Session cookies (`web/lib/session-cookie.ts`, names in `cookie-names.ts`): `cc_access` (httpOnly, lax, 8h, path `/`), `cc_refresh` (httpOnly, lax, 90d, path `/api/auth/refresh`), `cc_oauth_state`, `cc_oauth_next` (10 min, path `/api/auth/callback`). `secure` only when `NODE_ENV=production`. `web/proxy.ts` (Next 16 proxy, matcher `/me|/team|/org|/admin`) only checks that the `cc_access` cookie exists; real verification is in `currentUser()`. `/api/*` routes are **not** behind the proxy; each route calls `currentUser()` itself.

`currentUser()` (`web/lib/auth.ts:11`): reads `cc_access` cookie, `verifyAccessToken`, `user.findUnique`, returns `null` if missing or `deactivatedAt` set. **Cookie-only: it never reads an `Authorization` header.** Every page, route and action goes through it or a `require*` wrapper. This is the single seam an MCP server must replace with a bearer-token principal.

Ingest token auth (`apps/ingest/src/middleware/auth.ts`): `Authorization: Bearer cct_...`, kind must be `HOOK`, 5s positive cache (revocation lag up to 5s), `rateLimitMiddleware` 1000 req/min/IP on `/v1/*`. Admin routes use a shared `x-admin-secret` (`apps/ingest/src/routes/admin.ts:46-75`, constant-time compare).

### 1.5 What `apps/mcp` can reuse for an OAuth 2.1 authorization server

| Reuse as-is | Needs work | Missing entirely |
|---|---|---|
| `packages/auth`: `hashToken`, opaque `cct_` generator pattern, `issueAccessToken`/`verifyAccessToken` (EdDSA), `getPrivateKey/getPublicKey`, `GitHubProvider` login, `rotateRefreshToken` transaction pattern, `hashPassword/verifyPassword` | **Keys**: MCP needs the same keypair to verify web-issued tokens, or its own keypair + `kid` + JWKS. Today only web has the env. **Claims**: add `iss`, `aud` (RFC 8707 resource = MCP URL), `scope`, `client_id`; today tokens are `{kind,sub,jti,iat,exp}`. **Revocation**: JWT access tokens are unrevokable for 8h; MCP needs short TTL (5-15 min) or a `jti` denylist. **Refresh rotation**: add family/reuse detection. **Login UI/consent**: authorize endpoint must reuse the existing `/login` + `cc_access` cookie session (or its own GitHub redirect) and render a consent screen | Dynamic client registration (RFC 7591), `client`/`authorization_code`/`consent` tables, PKCE (S256) storage, `/.well-known/oauth-authorization-server`, `/.well-known/oauth-protected-resource` (RFC 9728), `/.well-known/jwks.json`, `WWW-Authenticate: Bearer resource_metadata=` on 401, scope model, token introspection |

Schema impact: `AuthToken` has no place for `clientId`/`scope`/`family`. Options: (a) new Prisma models `OAuthClient`, `OAuthAuthorizationCode`, and extend `AuthTokenKind` with `MCP_ACCESS`/`MCP_REFRESH`; (b) keep MCP access tokens as signed JWTs and store only refresh tokens. **Both need a `schema.prisma` change, which hits the squashed-migration drift trap** (`packages/db/AGENTS.md`; a new enum value must also be added to a `sql/migrations/000N_*.sql` catch-up like `0004_audit_action_catchup.sql`, enforced by a parity test). New `AuditAction` values (e.g. `MCP_TOOL_CALL`, `MCP_TOKEN_ISSUED`) have the same constraint. New tables are lower risk than new enum values, but any Prisma-managed change still goes through the init migration; read `packages/db/AGENTS.md` before touching.

Other facts relevant to the design:
- Personal API tokens already exist as `HOOK` tokens, but they authorise **only ingest**, have no scopes, and must never be accepted by the MCP server unless that is made an explicit decision (a HOOK token is long-lived at 365d and is written to disk by the CLI; `rotateRefreshToken` already refuses HOOK for the same privilege-crossing reason).
- `GITHUB_ALLOWED_ORG` enforcement exists on device flow only, not browser login (`callback/route.ts`). An MCP authorize flow should apply it.
- `login-rate-limit.ts` is in-process and keyed on `(ip,email)` + `email`; the OAuth `/token` and `/register` endpoints need their own limiter (see section 4).

---

## 2. Capability matrix

Conventions: `web/lib/X` = `apps/web/src/lib/X.ts`. "Principal" = who may call. All reads go through `getPrisma()` (run_kind guarded, INTERACTIVE only) unless noted `ALLRUNS` (`getAllRunsPrisma`, deliberately unguarded). **DESTRUCTIVE** = deletes/revokes/irreversibly changes state; **PRIVILEGE** = changes who can see or do what; **SIDE-EFFECT-ON-GET** = a page render writes.

Gates summary:

| Surface | Gate | Effective roles |
|---|---|---|
| `/me/*` | `currentUser()` per page (proxy only checks cookie presence) | any authenticated, non-deactivated user |
| `/me/grants`, `/me/grants/[id]` | `currentUser()` | any signed-in user, own rows only |
| `/me/grants/new` | `requireGrantRequester()` | ORG_ADMIN, INVESTIGATOR |
| `/team/[slug]/*` | `requireTeamLead(slug)` | active LEAD or MAINTAINER of that team, or ORG_ADMIN (any team) |
| `/org/*` (aggregate) | `requireOrgViewer()` | ORG_ADMIN, VIEWER_AGGREGATE, INVESTIGATOR |
| `/org/sessions/[id]`, `/org/sessions/[id]/transcript` | `currentUser()` + `resolveOrgSessionAccess` | ORG_ADMIN, or **any** user (even MEMBER) holding an active covering grant |
| `/admin/*` | `admin/layout.tsx:7` `requireOrgAdmin()` | ORG_ADMIN only |
| Server actions | each action re-checks (layouts do not protect actions) | see section 2.4 |

Note: `admin/access-grants/new/page.tsx:10` calls `requireGrantRequester()` but sits under `admin/layout.tsx`, so an INVESTIGATOR cannot actually reach it; the investigator path is `/me/grants/new` which reuses the same `requestGrant` action (`me/grants/new/page.tsx` imports `@/app/admin/access-grants/actions`).

### 2.1 Reads: pages

Columns: page | guard@line | data-access functions (all in `web/lib/<module>.ts`) | inline Prisma in page (line) | audit write in page (line).
Query modules named below all live in `apps/web/src/lib/` and are **not importable from another app** (see section 3). `directly in page` means the query has no named function at all and must be re-extracted from the `.tsx`.

#### /me (any authenticated user; own data only)

| Page | Guard | Data access | Inline Prisma | Audit |
|---|---|---|---|---|
| `/me/grants/new/page.tsx` | requireGrantRequester:17 |  |  |  |
| `/me/grants/page.tsx` | requireGrantRequester:49 |  | prisma@52 |  |
| `/me/insights/page.tsx` | currentUser:59 | `attribution-coverage`: getAttributionCoverage; `cohort-queries`: getUserShapeTrend; `effectiveness-queries`: getUserEffectiveness; `insights-queries`: getContinuitySummary, getMcpUsage, getNotificationKinds, getSessionSummary, getSkillOutcomes, getSkillSequences, getSkillSubagents, getSkillTrend, getSkillUsage, getSlashCommands, getSubagentUsage, getToolPerf, getUserCacheSummary, getUserModelRouting; `model-policy`: getModelPolicies; `recommendations`: buildRecommendations |  |  |
| `/me/page.tsx` | currentUser:89 | `effectiveness-queries`: getUserEffectiveness; `me-queries`: getModelMix, getRecentSessions, getTopTools, getUsageSummary; `oversight-queries`: getUserOversight |  |  |
| `/me/prs/[...pr]/page.tsx` | currentUser:43 | `pr-queries`: getPRDetail | prisma@69 |  |
| `/me/prs/page.tsx` | currentUser:164 |  | prisma@177 |  |
| `/me/report/page.tsx` | currentUser:19 | `reporting-queries`: getMyReport; `scatter-queries`: getUserCostDuration; `trend-queries`: getUserActivityHeatmap, getUserConcurrency, getUserTrends |  |  |
| `/me/search/page.tsx` | currentUser:15 | `search-queries`: searchOwnTranscripts |  |  |
| `/me/sessions/[id]/page.tsx` | currentUser:45 | `judge-queries`: getSessionJudgeScores; `scores`: readScores; `sessions-queries`: getSession, getSessionEvents, getSessionModelBreakdown, getSessionSkills, getSessionToolBreakdown, getSessionVisuals | prisma@73,91,106 |  |
| `/me/sessions/[id]/transcript/page.tsx` | currentUser:13 | `sessions-queries`: getSession |  |  |
| `/me/sessions/page.tsx` | currentUser:63 | `sessions-queries`: listDistinctRepos, listSessions | prisma@93 |  |
| `/me/settings/audit/page.tsx` | currentUser:39 | `me-queries`: getAuditLog |  |  |
| `/me/settings/page.tsx` | None |  |  |  |
| `/me/settings/privacy/page.tsx` | currentUser:10 | `visibility`: getVisibilityPolicy |  |  |
| `/me/settings/profile/page.tsx` | currentUser:7 |  |  |  |
| `/me/settings/tokens/page.tsx` | currentUser:8 |  | prisma@13 |  |
| `/me/trends/page.tsx` | currentUser:20 | `scatter-queries`: getUserCostDuration; `trend-queries`: getUserActivityHeatmap, getUserConcurrency, getUserTrends, listTrendRepos |  |  |

Notes on `/me`:
- Own-data scoping is by passing `user.id` into the query (`getSession(user.id, id)`, `listSessions(user.id, ...)`); there is no row-level security. Every MCP tool must take the principal's id from the token, never from an argument.
- `me/sessions/[id]/page.tsx:73,91,106` inlines three Prisma reads (grants on this session, feedback row, PR links). `me/prs/page.tsx:177` inlines the whole PR list query although `pr-queries.ts getUserPRs` exists. `me/grants/page.tsx:52` inlines the grants list. `me/settings/tokens/page.tsx:13` inlines the HOOK token list (same data as `GET /api/auth/tokens`).
- `me/sessions/page.tsx:93` and `me/sessions/[id]` use `ALLRUNS` (own facet counts; own drill-down incl. CI runs). `me-queries.ts getAuditLog` (`me/settings/audit`) is the "who viewed me" feed: `auditLog.findMany` where `targetUserId = me`.
- `/me/sessions/[id]/transcript` renders via `TranscriptViewer`, which fetches `GET /api/me/transcripts/[id]` (NDJSON from S3).
- `me/insights/page.tsx` is 703 lines and composes ~25 query functions from `insights-queries.ts` (620L), plus `recommendations.ts buildRecommendations` (pure, depends on 4 query modules).

#### /team/[slug] (LEAD/MAINTAINER of that team, or ORG_ADMIN)

Every query takes `visibleIds` from `resolveTeamVisibility(teamId)` (`web/lib/team-queries.ts:93`): active members (leftAt null) filtered by `VisibilityPolicy.shareMetadataWithTeam` (default true). That filter is the privacy boundary and **must** be reproduced for any team tool.

| Page | Guard | Data access | Inline Prisma | Audit |
|---|---|---|---|---|
| `/team/[slug]/adoption/page.tsx` | requireTeamLead:21 | `team-queries`: getTeamSessionFrequencyDistribution, resolveTeamVisibility |  |  |
| `/team/[slug]/agents/page.tsx` | requireTeamLead:23 | `attribution-coverage`: getAttributionCoverage, sumAttributed; `team-queries`: getTeamSubagentStats, resolveTeamVisibility |  |  |
| `/team/[slug]/mcp/page.tsx` | requireTeamLead:26 | `attribution-coverage`: addNullable, getAttributionCoverage, sumAttributed; `subject-quality-queries`: getMcpQuality, getSubjectScoreSeries; `team-queries`: getTeamMcpDetails, resolveTeamVisibility |  |  |
| `/team/[slug]/member/[login]/page.tsx` | requireTeamLead:23 | `sessions-queries`: listSessions; `team-queries`: getMemberForTeam |  | AUDIT@31 |
| `/team/[slug]/member/[login]/sessions/[id]/page.tsx` | requireTeamLead:36 | `sessions-queries`: getSession, getSessionEvents, getSessionModelBreakdown, getSessionSkills, getSessionToolBreakdown; `team-queries`: getMemberForTeam |  | AUDIT@44 |
| `/team/[slug]/member/[login]/sessions/[id]/transcript/page.tsx` | requireTeamLead:23 | `sessions-queries`: getSession; `team-queries`: getMemberForTeam |  | AUDIT@52 |
| `/team/[slug]/page.tsx` | requireTeamLead:44 | `attribution-coverage`: getAttributionCoverage; `effectiveness-queries`: getTeamEffectivenessDistribution, getTeamFrictionTrend; `model-policy`: getModelPolicies; `oversight-queries`: getTeamOversight; `routing-queries`: computeRoutingRecommendations; `team-queries`: getTeamModelMix, getTeamRoutingBreakdown, getTeamSummaryWithDelta, getTeamTopTools, resolveTeamVisibility |  |  |
| `/team/[slug]/prs/page.tsx` | requireTeamLead:26 | `team-queries`: getTeamPRDeliveryStats, getTeamPrRollups, resolveTeamVisibility |  |  |
| `/team/[slug]/report/page.tsx` | requireTeamLead:25 | `reporting-queries`: getTeamReport; `scatter-queries`: getTeamCostDuration; `team-queries`: resolveTeamVisibility; `trend-queries`: getTeamActivityHeatmap, getTeamConcurrency, getTeamTrends |  |  |
| `/team/[slug]/roster/page.tsx` | requireTeamLead:29 | `team-queries`: getTeamRoster |  | AUDIT@34 |
| `/team/[slug]/sessions/[id]/page.tsx` | requireTeamLead:37 | `sessions-queries`: getSession, getSessionEvents, getSessionModelBreakdown, getSessionOrgContext, getSessionSkills, getSessionToolBreakdown; `team-queries`: getMemberForTeamByUserId, resolveTeamVisibility |  | AUDIT@54 |
| `/team/[slug]/sessions/page.tsx` | requireTeamLead:45 | `team-queries`: listTeamSessions, resolveTeamVisibility; `trend-queries`: listTrendRepos |  |  |
| `/team/[slug]/skills/[kind]/[name]/page.tsx` | requireTeamLead:38 | `attribution-coverage`: getAttributionCoverage; `team-queries`: getTeamSkillCostComparison, getTeamSkillDailyTrend, getTeamSkillTopUsers, getTeamSkillUsage, resolveTeamVisibility |  |  |
| `/team/[slug]/skills/page.tsx` | requireTeamLead:40 | `attribution-coverage`: getAttributionCoverage; `subject-quality-queries`: getDeprecationCandidates, getSkillQuality, getSubjectScoreSeries; `team-queries`: getTeamDailySkillVolume, getTeamSkillAdopterCount, getTeamSkillAdoptionFunnel, getTeamSkillUsage, resolveTeamVisibility |  |  |
| `/team/[slug]/tools/page.tsx` | requireTeamLead:30 | `attribution-coverage`: getAttributionCoverage; `team-queries`: getTeamSkillUsage, getTeamToolCategoryBreakdown, getTeamToolStats, getTeamUniqueToolCount, resolveTeamVisibility |  |  |
| `/team/[slug]/trends/page.tsx` | requireTeamLead:31 | `scatter-queries`: getTeamCostDuration; `team-queries`: resolveTeamVisibility; `trend-queries`: getTeamActivityHeatmap, getTeamConcurrency, getTeamTrends, listTrendRepos |  |  |

Notes on `/team`:
- Audit rows are written on render (fire-and-forget `void writeAuditLog`) for: roster (`EXPORT_TEAM`, `roster/page.tsx:34`), member page (`VIEW_SESSION`, `member/[login]/page.tsx:31`), member session (`:44`), member transcript page (`:52`), team session detail (`sessions/[id]/page.tsx:54`). Reads of aggregate pages (adoption, tools, skills, mcp, trends, prs, report) are **not** audited.
- Per-member drill-down requires `getMemberForTeam(...).canViewStats` (`shareMetadataWithTeam`); transcripts additionally require `canViewTranscripts` (`shareTranscriptsWithTeam`, default **false**) (`team-queries.ts:312-367`).
- `team/[slug]/sessions/[id]` resolves the session via `getSessionOrgContext(id)` (cross-user, unscoped by team) and then requires the owner to be in `visibleIds` and an active member of *this* team (`getMemberForTeamByUserId`); `transcriptHref` is only emitted when `canViewTranscripts`.

#### /org (ORG_ADMIN, VIEWER_AGGREGATE, INVESTIGATOR)

Population: `orgVisibleUserIds(since)` (`web/lib/org-queries.ts:87`): non-deactivated users with sessions in window and `shareMetadataWithOrg` true or no policy row. Not every org query applies it; check per query when extracting.

| Page | Guard | Data access | Inline Prisma | Audit |
|---|---|---|---|---|
| `/org/adoption/page.tsx` | requireOrgViewer:19 | `org-queries`: getActiveUsersTrend, getAdoptionByTeam, getOrgSummary, getSessionFrequencyDistribution |  |  |
| `/org/agents/page.tsx` | requireOrgViewer:18 | `attribution-coverage`: getAttributionCoverage, sumAttributed; `org-queries`: getAgentTypeComparison, getOrgSubagentStats, orgVisibleUserIds |  |  |
| `/org/benchmarks/page.tsx` | requireOrgViewer:61 | `org-queries`: getTeamBenchmarks |  |  |
| `/org/dashboard/page.tsx` | requireOrgViewer:71 | `cohort-queries`: getOrgCohortFriction; `org-queries`: getActiveBudget, getAnomalies, getCostByModel, getCostByRepo, getCostByTeam, getOrgAdoptionFunnel, getOrgEffectiveness, getOrgFrictionTrend, getOrgSummaryWithDelta, getOrgTopTools, getSpendForecast, getTeamModelGovernance, getTeamSpendForecast, getWeeklyCostTrend; `projection-queries`: getGuardMetrics, getSpendActuals; `projections`: listClosedProjections, realizeProjection, recordProjections |  |  |
| `/org/delivery/page.tsx` | requireOrgViewer:20 | `org-queries`: getOrgCheckHealth, getOrgPRDeliveryStats, getOrgReviewHealth, getPRWeeklyTrend, getTopReposByPR |  |  |
| `/org/governance/page.tsx` | requireOrgViewer:25 | `oversight-queries`: getOrgOversight; `pr-provenance-queries`: getAgentPrProvenance | prisma@32 |  |
| `/org/knowledge/page.tsx` | requireOrgViewer:25 | `knowledge-queries`: getKnowledgeTopics |  |  |
| `/org/mcp/page.tsx` | requireOrgViewer:23 | `attribution-coverage`: addNullable, getAttributionCoverage, sumAttributed; `org-queries`: getMcpServerDetails, orgVisibleUserIds; `subject-quality-queries`: getMcpFailureSplit, getMcpQuality, getSubjectScoreSeries |  |  |
| `/org/models/page.tsx` | requireOrgViewer:86 | `attribution-coverage`: getAttributionCoverage; `model-policy`: getModelPolicies; `org-queries`: getOrgModelDetail, getOrgModelRoutingBreakdown, getRoutingSpendByTeam, orgVisibleUserIds; `projection-queries`: getGuardMetrics, getRoutingActuals; `projections`: listClosedProjections, realizeProjection, recordProjections; `routing-queries`: computeRoutingRecommendations |  |  |
| `/org/prompts/page.tsx` | requireOrgViewer:22 | `prompt-queries`: getPromptIntents |  |  |
| `/org/quality/page.tsx` | requireOrgViewer:33 | `quality-queries`: getDefectAttributions, getOutcomesByFrictionBand |  |  |
| `/org/report/page.tsx` | requireOrgViewer:23 | `reporting-queries`: getOrgReport; `scatter-queries`: getOrgCostDuration; `trend-queries`: getOrgActivityHeatmap, getOrgConcurrency, getOrgTrends |  |  |
| `/org/roi/page.tsx` | requireOrgViewer:34 | `roi-queries`: getBusinessValueEconomics, getCiCostCorrelation, getCommitProvenance, getOrgRoiSummary, getRoiByRepo, getSpendByEpic, getSpendByIssueType, getSpendByJiraKey, getSpendByProject, getStoryPointEconomics |  |  |
| `/org/search/page.tsx` | requireOrgViewer:30 | `org-queries`: searchSessions, searchTranscripts | prisma@67 |  |
| `/org/security/page.tsx` | requireOrgViewer:60 | `security-queries`: getCategoryExposure, getEgressServers, getLargeOutputEvents, getRecentSecretExposures, getRedactionExposure, getRepoExposure | prisma@65 |  |
| `/org/sessions/[id]/page.tsx` | currentUser:37 | `sessions-queries`: getSession, getSessionEvents, getSessionModelBreakdown, getSessionOrgContext, getSessionSkills, getSessionToolBreakdown |  | AUDIT@58 |
| `/org/sessions/[id]/transcript/page.tsx` | currentUser:26 | `sessions-queries`: getSession, getSessionOrgContext |  |  |
| `/org/sessions/compare/page.tsx` | requireOrgViewer:54 | `org-queries`: searchSessions; `session-compare-queries`: diffToolMix, getComparePickSummary, getSessionComparison, metricDelta |  |  |
| `/org/skills/[kind]/[name]/page.tsx` | requireOrgViewer:31 | `attribution-coverage`: getAttributionCoverage; `org-queries`: getOrgSkillCostComparison, getOrgSkillDailyTrend, getOrgSkillTopUsers, getSkillRoi, getSkillUsage, orgVisibleUserIds; `subject-quality-queries`: getSkillQuality, getSubjectScoreSeries |  |  |
| `/org/skills/page.tsx` | requireOrgViewer:35 | `attribution-coverage`: getAttributionCoverage; `org-queries`: getDailySkillVolume, getOrgSkillAdopterCount, getOrgSkillSequences, getSkillAdoptionFunnel, getSkillUsage, orgVisibleUserIds; `subject-quality-queries`: getDeprecationCandidates, getSkillQuality, getSubjectScoreSeries |  |  |
| `/org/teams/page.tsx` | requireOrgViewer:9 |  | prisma@11 |  |
| `/org/tools/page.tsx` | requireOrgViewer:42 | `attribution-coverage`: getAttributionCoverage; `org-queries`: getDailyToolVolume, getMcpServerUsage, getOrgSkillSequences, getOrgUniqueToolCount, getSkillAdoptionFunnel, getSkillRoi, getSkillUsage, getTeamSkillMatrix, getToolCategoryBreakdown, getToolStats, orgVisibleUserIds |  |  |
| `/org/trends/page.tsx` | requireOrgViewer:20 | `scatter-queries`: getOrgCostDuration; `trend-queries`: getOrgActivityHeatmap, getOrgConcurrency, getOrgTrends, listTrendRepos |  |  |

Notes on `/org`:
- `/org/sessions/[id]` writes `VIEW_SESSION` (`org/sessions/[id]/page.tsx:58`) on render. `/org/sessions/compare` writes `VIEW_SESSION` per compared session from inside the query layer (`web/lib/session-compare-queries.ts:62,246`), which is why that module imports `audit`, `auth` and `roles` (see section 3).
- **SIDE-EFFECT-ON-GET**: `/org/dashboard` (`org/dashboard/page.tsx:200`) and `/org/models` (`org/models/page.tsx:184`) call `recordProjections()` (`web/lib/projections.ts:419`, `db.projection.createMany` at `:456`), inserting claim rows on first render of a period. Any MCP read tool for these views must either replicate that registration or skip it consciously; a naive read-only port would never register or realise projections.
- `/org/dashboard` and `/org/benchmarks` vary output on `isOrgAdmin(orgRole)` (`dashboard/page.tsx:72,110` gates `getTeamModelGovernance` to admins; `benchmarks/page.tsx:62,130` shows per-team detail to admins only). An MCP tool for these needs the same viewer-vs-admin split, not just `requireOrgViewer`.
- `org/search/page.tsx` -> `searchSessions`/`searchTranscripts` (`org-queries.ts` + `search-queries.ts searchTranscriptMatches`) returns matches across users; `search/page.tsx:31` `canViewIndividuals(orgRole)` (ORG_ADMIN only) is passed into `searchSessions(..., canView)` to decide whether individual rows show; the same applies to `/org/sessions/compare` (`compare/page.tsx:55`).
- `org/security/page.tsx` surfaces `getRecentSecretExposures` and counts of `EXPORT_*` audit actions (`security/page.tsx:88` queries `auditLog` directly).
- `org/governance/page.tsx:32` inlines Prisma, `org/teams/page.tsx:11` inlines `team.findMany`, `org/search/page.tsx:67` inlines facet counts (ALLRUNS).

#### /admin (ORG_ADMIN)

| Page | Guard | Data access | Inline Prisma | Audit |
|---|---|---|---|---|
| `/admin/access-grants/new/page.tsx` | requireGrantRequester:10 |  |  |  |
| `/admin/access-grants/page.tsx` | requireOrgAdmin:123 |  | prisma@125 |  |
| `/admin/adapters/page.tsx` | requireOrgAdmin:50 |  | prisma@55 |  |
| `/admin/alerts/page.tsx` | requireOrgAdmin:54 |  | prisma@56 |  |
| `/admin/jobs/page.tsx` | requireOrgAdmin:38 | `judge-queries`: getJudgeSpend | prisma@40 |  |
| `/admin/model-policy/page.tsx` | requireOrgAdmin:127 | `model-policy`: buildModelPolicy, getModelPolicyOverrides; `price-client`: getModelPrices |  |  |
| `/admin/org-roles/page.tsx` | requireOrgAdmin:37 |  | prisma@39 |  |
| `/admin/page.tsx` | None |  |  |  |
| `/admin/price-tables/page.tsx` | requireOrgAdmin:193 | `unpriced-queries`: getUnpricedModels |  |  |
| `/admin/retention/page.tsx` | requireOrgAdmin:19 |  | prisma@21 |  |
| `/admin/team-roles/page.tsx` | requireOrgAdmin:27 |  | prisma@29 |  |

Notes on `/admin`:
- Almost every admin page reads Prisma **inline** (no function): `access-grants:125`, `adapters:55` (+`$queryRaw` at `:85`, ALLRUNS), `alerts:56`, `jobs:40`, `org-roles:39` (lists users), `retention:21`, `team-roles:29`. `model-policy` and `price-tables` fetch prices over HTTP from ingest (`web/lib/price-client.ts`; `price-tables/page.tsx:42` fetches `${INGEST_URL}/v1/price-table?agent=`), so the MCP server needs `INGEST_URL` or a package-level price source.
- `admin/page.tsx` and `me/settings/page.tsx` are pure redirects.

### 2.2 Reads and writes: route handlers (`web/app/api/**/route.ts`)

All wrapped by `withRouteLogging` (`web/lib/api-logging.ts`: request-id + start/end logs, converts throws to 500 JSON). None is behind `proxy.ts`; each does its own auth.

| Route | Method | File:line | Principal | Reads / writes | Data access | Audit | Notes |
|---|---|---|---|---|---|---|---|
| `/api/me/transcripts/[id]` | GET | `api/me/transcripts/[id]/route.ts:13` | any user, **own** session only | R: S3 object (NDJSON stream) | `getAllRunsPrisma().session.findFirst({sessionId,userId})` (inline), `web/lib/s3.ts streamTranscript` | none | ALLRUNS |
| `/api/me/export` | GET | `api/me/export/route.ts:27` | any user | R: all own sessions as CSV (loops `listSessions` pages) | `sessions-queries.ts:93 listSessions` | none | query params repo,status,shape,agent,from,to,band,mode |
| `/api/me/report` | GET | `api/me/report/route.ts:12` | any user | R: digest json/md/csv/bundle | `reporting-queries.ts:31 getMyReport`, `trend-queries getUserTrends/Concurrency/ActivityHeatmap`, `scatter-queries getUserCostDuration`, `reporting-route.ts` | none | `?range=7|30|90&format=json|md|csv|bundle` |
| `/api/me/delete` | POST | `api/me/delete/route.ts:11` | any user | **W**: `deletion_requests` row + `auditLog` (DELETE_REQUEST), in one `$transaction` | inline Prisma | `DELETE_REQUEST` | **DESTRUCTIVE** (queues erasure, executed later by `apps/ingest/src/jobs/run-deletions.ts`). No confirmation or cancel path server-side |
| `/api/org/report` | GET | `api/org/report/route.ts:12` | `requireOrgViewer` | R: org digest | `reporting-queries.ts:121 getOrgReport`, `trend-queries getOrg*`, `scatter-queries getOrgCostDuration` | none | |
| `/api/org/models/simulate` | GET | `api/org/models/simulate/route.ts:17` | `requireOrgViewer` | R: routing savings estimate | `org-queries getOrgModelRoutingBreakdown`, `model-policy getModelPolicies`, `routing-queries sumRoutingSpend`, `packages/schemas simulateRouting` | none | params agent,from,to,share,range |
| `/api/org/transcripts/[id]` | GET | `api/org/transcripts/[id]/route.ts:15` | `currentUser` + `resolveOrgSessionAccess` (ORG_ADMIN or grant) | R: S3 transcript of **another user** | `sessions-queries getSessionOrgContext`, `roles resolveOrgSessionAccess`, `s3 streamTranscript` | `VIEW_TRANSCRIPT` **before** streaming, fail-closed 503 if audit insert fails (`:58-67`) | admin path needs owner's `shareTranscriptsWithOrg` OR `?justification=` (10..1000 chars, `audit.ts:23`); grant path needs none. Highest-sensitivity read |
| `/api/team/[slug]/report` | GET | `api/team/[slug]/report/route.ts:13` | `requireTeamLead` | R: team digest | `reporting-queries.ts:61 getTeamReport`, `team-queries resolveTeamVisibility`, `trend-queries getTeam*`, `scatter-queries getTeamCostDuration` | none | |
| `/api/team/[slug]/member/[login]/transcripts/[id]` | GET | `api/team/[slug]/member/[login]/transcripts/[id]/route.ts:17` | inline: active LEAD/MAINTAINER of the team (**no ORG_ADMIN bypass**, `:47`) | R: S3 transcript of a team member | `team-queries getMemberForTeam` (needs `canViewTranscripts`), inline session lookup (ALLRUNS), `s3` | `VIEW_TRANSCRIPT` fail-closed (`:67`) | |
| `/api/team/[slug]/sessions/stream` | GET (SSE) | `api/team/[slug]/sessions/stream/route.ts:32` | inline: LEAD/MAINTAINER **or ORG_ADMIN** (`:56-60`) | R: polls active sessions every 3s, max 240s | `team-queries resolveTeamVisibility`, `listActiveTeamSessions` (`:656`) | `VIEW_SESSION` at stream start, fire-and-forget | `maxDuration=270`. Long-lived; maps awkwardly to MCP (use polling tool or resource subscription) |
| `/api/auth/*` | | see 1.4 | | | | | |
| `/health` | GET | `app/health/route.ts` | public | static `{status:'ok'}` | | | |
| `/metrics` | GET | `app/metrics/route.ts` | **public, unauthenticated** | Prometheus registry (`web/lib/metrics.ts`) | | | not behind any auth; do not copy |

### 2.3 Writes: server actions and other mutations

Server actions are `'use server'` files; each re-checks its guard (the page/layout gate does not protect an action). Form inputs are `FormData`; return type `ActionResult` (`web/lib/action-result.ts`). `withActionResult` rethrows anything with a `digest` string (Next redirect/notFound), so a failed guard surfaces as a 404 throw, not an `ok:false` result. All paths below are under `apps/web/src/app/`.

| Action | File:line | Guard | Writes | Audit action | Flags |
|---|---|---|---|---|---|
| `saveProfile` | `me/settings/profile/actions.ts:7` | `currentUser` | `user.update` displayName (<=120), email (regex, unique) | none | not audited; email is also the login identifier and the key `shareSession` resolves targets by |
| `savePrivacySettings` | `me/settings/privacy/actions.ts:9` | `currentUser` | `visibilityPolicy.upsert` via `web/lib/visibility.ts updateVisibilityPolicy`: 5 booleans | none | **PRIVILEGE**: controls who can see own metadata/transcripts and whether LLM judge may read transcripts. Unaudited, so an MCP tool could silently widen exposure. Recommend an audit row + extra confirmation for any `share*` -> true change |
| `shareSession` | `me/sessions/[id]/actions.ts:23` | `currentUser` + owns session (`getSession(user.id,id)`) | `accessGrant.create` (auto-approved, `SINGLE_SESSION`, 1/7/30 days, target by **email**) | `GRANT_APPROVED` (`void`, `:89`) | **PRIVILEGE**: grants another user full-transcript access. Not an `ActionResult` (returns `ShareResult`) |
| `revokeShare` | `me/sessions/[id]/actions.ts:319` | `currentUser` + owns session | `accessGrant.updateMany revokedAt` | `GRANT_REVOKED` (`void`, `:365`) | DESTRUCTIVE (revocation) |
| `submitSessionFeedback` | `me/sessions/[id]/actions.ts:129` | `currentUser` + owns session | `$transaction`: `sessionFeedback.upsert/deleteMany` + `scores` rows via `web/lib/scores.ts upsertScore/deleteScore` (`source=HUMAN`) | none | clears labels when all inputs empty (`deleteScore`). Fields: sentiment up/down, note, rubricShape, taskOutcome |
| `linkSessionPR` | `me/sessions/[id]/actions.ts:222` | `currentUser` + owns session (ALLRUNS) | `sessionPRLink.upsert` (MANUAL) then `computePRRollup` (`packages/db`) | none | changes cost attribution on the PR |
| `unlinkSessionPR` | `me/sessions/[id]/actions.ts:276` | `currentUser` + owns session | `sessionPRLink.deleteMany` + rollup recompute | none | DESTRUCTIVE (link delete) |
| `requestGrant` | `admin/access-grants/actions.ts:19` | `requireGrantRequester` (ORG_ADMIN, INVESTIGATOR) | `accessGrant.create` (pending, no `grantedAt`) | `GRANT_REQUESTED` (awaited, `:43`) | scope `SINGLE_SESSION` needs targetSessionId, `USER_SESSIONS` needs targetUserId; justification >= 3 chars |
| `approveGrant` | `admin/access-grants/actions.ts:60` | `requireOrgAdmin` | `accessGrant.updateMany` set `grantedAt`, `expiresAt` (hours, default 48, **no upper bound**), `grantedByUserId` | `GRANT_APPROVED` (`:91`) | **PRIVILEGE**. An ORG_ADMIN can approve their own request (no self-approval check) |
| `approveAllPending` | `admin/access-grants/actions.ts:108` | `requireOrgAdmin` | bulk `updateMany` of every pending grant | one `GRANT_APPROVED` per grant (`:126`) | **PRIVILEGE + bulk**. Race: the audit loop uses the pre-read list, the update uses a re-evaluated `where`, so a grant requested between them is approved without an audit row. Do not expose as one MCP tool without an explicit id list |
| `revokeGrant` | `admin/access-grants/actions.ts:140` | `requireOrgAdmin` | `accessGrant.updateMany revokedAt` | `GRANT_REVOKED` (`:163`) | DESTRUCTIVE |
| `setOrgRole` | `admin/org-roles/actions.ts:23` | `requireOrgAdmin` | `user.updateMany orgRole` in {MEMBER, VIEWER_AGGREGATE, INVESTIGATOR, ORG_ADMIN} | `ROLE_GRANT` (`:45`) | **PRIVILEGE (escalation)**. Cannot demote self. No "last admin" check beyond that |
| `setTeamRole` | `admin/team-roles/actions.ts:19` | `requireOrgAdmin` | `teamMember.updateMany roleInTeam` in {MEMBER, LEAD} (MAINTAINER is **not** assignable; it comes from GitHub sync) where `leftAt:null` | `ROLE_GRANT` (`:48`) | **PRIVILEGE** |
| `setTeamRetention` | `admin/retention/actions.ts:16` | `requireOrgAdmin` | `team.updateMany retentionDays` (null = global default, int >= 1) | `RETENTION_OVERRIDE_CHANGED` (`:41`) | **DESTRUCTIVE in effect**: shortening retention causes transcripts/data to be swept by `sweep-retention` |
| `updateJobConfig` | `admin/jobs/actions.ts:18` | `requireOrgAdmin` | `jobConfig.updateMany` enabled, runHourUtc, runMinuteUtc; job must be in `CONFIGURABLE_JOBS` (`web/lib/configurable-jobs.ts:32`: sweep-retention, index-transcripts, compute-effectiveness, compute-trajectory-scores, compute-subject-scores, link-turn-events, compute-cost-attribution, evaluate-alerts, refresh-caggs, judge-sessions, send-report-digest) | `ADMIN_JOB_CONFIG_CHANGED` (`:64`) | **PRIVILEGE**: enabling `judge-sessions` = paid model reads of transcripts; disabling `sweep-retention` stops ageing out |
| `triggerJob` | `admin/jobs/actions.ts:73` | `requireOrgAdmin` | `jobConfig.updateMany runRequestedAt=now` where `enabled:true` (picked up by ingest scheduler) | `ADMIN_JOB_TRIGGERED` (`:98`) | triggers `sweep-retention` etc. Asynchronous |
| `setModelTierOverride` | `admin/model-policy/actions.ts:79` | `requireOrgAdmin` | `modelPolicy.upsert` tierOverrides (agentType, model, tier or '' to clear) | `MODEL_POLICY_CHANGED` (`:128`) | |
| `setAllowedModels` | `admin/model-policy/actions.ts:148` | `requireOrgAdmin` | `modelPolicy.upsert` allowedModels (comma/newline list) | `MODEL_POLICY_CHANGED` (`:165`) | |
| `setCheapCategories` | `admin/model-policy/actions.ts:190` | `requireOrgAdmin` | `modelPolicy.upsert` cheapCategories | `MODEL_POLICY_CHANGED` (`:208`) | |
| `toggleRule` | `admin/alerts/actions.ts:16` | `requireOrgAdmin` | `alertRule.updateMany enabled` | **none** | |
| `updateBudgetThreshold` | `admin/alerts/actions.ts:37` | `requireOrgAdmin` | `alertRule.updateMany params` (zod `BudgetThresholdParamsSchema` from `packages/schemas`) | **none** | |
| `addChannel` | `admin/alerts/actions.ts:67` | `requireOrgAdmin` | `alertChannelConfig.create` {webhook:{url}, slack_webhook:{webhookUrl}, email:{to}} | **none** | **SECURITY**: target URL is stored with **no validation** here and ingest sends to it with a bare `fetch(url)` (`apps/ingest/src/lib/notify/webhook.ts:7`, `slack.ts:11`): no scheme/host allowlist, so POSTs to internal addresses are possible (SSRF; payload is aggregate alert data). If exposed via MCP, a prompt-injected agent could add such a channel. Add validation before exposing |
| `toggleChannel` | `admin/alerts/actions.ts:89` | `requireOrgAdmin` | `alertChannelConfig.updateMany enabled` | none | |
| `deleteChannel` | `admin/alerts/actions.ts:107` | `requireOrgAdmin` | `alertChannelConfig.deleteMany` | none | **DESTRUCTIVE**, hard delete, unaudited |
| `acknowledgeAlert` | `admin/alerts/actions.ts:122` | `requireOrgAdmin` | `alertEvent.updateMany` ack | `ALERT_ACKNOWLEDGED` (`void`, `:136`) | |
| `silenceRule` | `admin/alerts/actions.ts:142` | `requireOrgAdmin` | `alertRule.updateMany silencedUntil` (1/4/24/72 h) | `ALERT_SILENCED` (`void`, `:160`) | |
| `unsilenceRule` | `admin/alerts/actions.ts:170` | `requireOrgAdmin` | `alertRule.updateMany silencedUntil=null` | none | |

Writes outside server actions:

| Mutation | Where | Principal | Writes | Audit | Flags |
|---|---|---|---|---|---|
| Revoke hook token | `POST /api/auth/token/revoke` (`token/revoke/route.ts:16`) | owner | `authToken.update revokedAt` (via `packages/auth revokeToken`) | `HOOK_TOKEN_REVOKED` (awaited) | DESTRUCTIVE (kills the dev's CLI telemetry) |
| Mint hook token | `POST /api/auth/token`, `POST /api/auth/device/poll` | credentials / GitHub device flow | `authToken.create` (HOOK) | `HOOK_TOKEN_ISSUED` | **must not be exposed via MCP**: yields a long-lived credential |
| Sign out everywhere | `POST /api/auth/logout` | cookie | revoke all REFRESH tokens | none | |
| Request erasure | `POST /api/me/delete` | owner | `deletion_requests` + audit | `DELETE_REQUEST` | **DESTRUCTIVE** (see 2.2) |
| Login-time sync | `GET /api/auth/callback` -> `web/lib/sync-login-teams.ts` | system | upserts `team`, `team_member`; soft-deletes missing memberships (not when list is empty) | none | |
| Projection registration | `recordProjections` from `/org/dashboard`, `/org/models` | viewer render | `projection.createMany` | none | SIDE-EFFECT-ON-GET |
| Audit writes on render | team/org session pages | lead/admin render | `audit_log` | VIEW_SESSION, EXPORT_TEAM | SIDE-EFFECT-ON-GET; an MCP read tool replicating these pages must write the same row |
| Ingest admin job run | `POST /admin/jobs/:name/run` (`apps/ingest/src/routes/admin.ts:71`) | shared `x-admin-secret` (404 if unset) | runs a job now | audit row without a user (`:107`) | a second, **user-less** path to the same jobs as `triggerJob`; MCP must not call it |

Not present in the web app (so nothing to port): creating users or teams, price-table editing (read-only view fetching ingest), alert-rule creation, admin deletion/editing of another user's sessions.

### 2.4 Role -> capability summary (what MCP scopes should map to)

| Capability bundle | Min principal | Tools it implies |
|---|---|---|
| `me:read` | any active user | everything under `/me` reads, `/api/me/{transcripts,export,report}`, `GET /api/auth/tokens` |
| `me:write` | any active user | `saveProfile`, `savePrivacySettings`, `submitSessionFeedback`, `linkSessionPR`, `unlinkSessionPR`, `shareSession`, `revokeShare` (the last two are PRIVILEGE) |
| `me:destructive` | any active user | `POST /api/me/delete`, token revoke |
| `team:read` | LEAD/MAINTAINER of the team, or ORG_ADMIN | all `/team/[slug]` pages, `/api/team/[slug]/report`, stream; member transcripts: LEAD/MAINTAINER **only** (no admin bypass) |
| `org:read` | VIEWER_AGGREGATE, INVESTIGATOR, ORG_ADMIN | all `/org` aggregate pages, `/api/org/report`, `/api/org/models/simulate` |
| `org:session` | ORG_ADMIN, or anyone with an active grant | `/org/sessions/[id]`, transcript (audited, fail-closed) |
| `grants:request` | INVESTIGATOR, ORG_ADMIN | `requestGrant`, `/me/grants` list |
| `admin:read` / `admin:write` | ORG_ADMIN | every `/admin` page and action |

Because roles can change after a token is issued, the MCP server should resolve role at call time (as the web app does), and scopes in a token should be an upper bound only (token scope AND live role).

---

## 3. Reuse risks: where the code lives

### 3.1 Already in packages (importable today)

| Package | Relevant exports | Used for |
|---|---|---|
| `packages/db` | `createClient`, `withInteractiveOnly` (run_kind guard, `src/run-kind-client.ts`), generated enums (`OrgRole`, `TeamRole`, `AuditAction`, ...), `Prisma`, `computePRRollup` (`src/pr-rollup.ts`), `scoreUpsertSql` (`src/score-upsert.ts`), `getJiraProjectAllowlist`, `applySqlMigrations`, `isUniqueViolation` | client + guard + PR rollup (already shared with ingest / github-app) |
| `packages/auth` | token issue/verify, keys, password, `GitHubProvider`, device flow, keychain | section 1. **Caveat**: `index.ts` re-exports `keychain.ts`, which dynamically imports native `keytar` (`keychain.ts:12`; it is a hard `dependency` in `package.json`) and the barrel pulls `@ai-agents-observability/github`. Harmless at runtime (lazy, try/catch) but `keytar` must install in the mcp image; consider a `./server` subpath export without keychain |
| `packages/schemas` | zod event contract, `toolCategory`, cost-attribution arithmetic, `simulateRouting`, `resolveModelPolicySnapshot`, `parseTierOverrides`, `BudgetThresholdParamsSchema`, judge/trajectory scorers, agent registry/display names | pure logic. Web `model-policy.ts` is already a thin adapter over it |
| `packages/github` | Octokit wrapper | login, team sync |
| `packages/redaction` | scrub rules | write path only |

### 3.2 Trapped inside `apps/web/src/lib` (not importable by another app)

Web has no exports map and apps cannot depend on each other; an `apps/mcp` import of `@/lib/*` would drag in the Next app. The good news: **the query layer is almost framework-free**. Of 26 `*-queries.ts` modules, only `session-compare-queries.ts` (via `audit`, `auth`, `roles`) imports Next-bound code; `projection-queries.ts` uses React `cache`. Everything else needs only `./prisma`.

| Module (`apps/web/src/lib/`) | LOC | Exports (fn) | Couplings that block a move | Direction |
|---|---|---|---|---|
| `org-queries.ts` | 2871 | 50 | `./prisma`, `attribution-coverage`, `effectiveness-queries`, `search-queries`, `sessions-queries`, `tool-usage`; 17 call sites of `orgVisibleUserIds` | move as a unit |
| `team-queries.ts` | 1420 | 26 | imports `org-queries`, `sessions-queries`, `tool-usage` | move with org |
| `insights-queries.ts` | 620 | 14 | `./prisma` only | move |
| `subject-quality-queries.ts` | 602 | 7 | `./prisma`, `stats` | move |
| `sessions-queries.ts` | 593 | 10 | `./prisma`. Core of own-session and cross-user context (`getSessionOrgContext:548`, `listSessions:93`, `getSession:190`) | move |
| `roi-queries.ts` | 508 | 10 | `./prisma` | move |
| `trend-queries.ts` / `scatter-queries.ts` / `security-queries.ts` / `quality-queries.ts` / `search-queries.ts` / `knowledge-queries.ts` / `prompt-queries.ts` / `oversight-queries.ts` / `pr-provenance-queries.ts` / `cohort-queries.ts` / `effectiveness-queries.ts` / `me-queries.ts` / `judge-queries.ts` / `unpriced-queries.ts` / `pr-queries.ts` / `routing-queries.ts` | 87..340 | 1..11 each | `./prisma` (some `tool-usage`, `attribution-coverage`, `effectiveness`, `scores`) | move |
| `projections.ts` + `projection-queries.ts` | 563 + 222 | 6 + 3 | `projection-queries.ts:2` imports `cache` from `react` (per-request memoisation; replace with a plain function or per-call memo) and imports `routing-queries` | move after replacing React `cache` |
| `reporting.ts` + `reporting-queries.ts` | 344 + 175 | 7 + 3 | `reporting-queries` composes `me-`, `org-`, `team-queries`. `reporting.ts` is pure (digest, csv, md, bundle). `ingest/src/jobs/send-report-digest.ts` produces a digest on its own, so there is already a **parallel implementation** to reconcile | move pure `reporting.ts` to `packages/schemas` or a new pkg |
| `session-compare-queries.ts` | 261 | 4 | **hard**: calls `currentUser()`, `resolveOrgSessionAccess()` and `writeAuditLog()` *inside the query function* (`:15-62,246`). Authorisation + audit are welded to the read | split: pure diff/pick functions move; access check + audit become the caller's job |
| `scores.ts`, `visibility.ts`, `model-policy.ts`, `attribution-coverage.ts`, `effectiveness.ts`, `stats.ts`, `recommendations.ts`, `tool-usage.ts`, `ci-pass-rate.ts`, `transcript-parser.ts`, `grant-policy.ts`, `reporting-range.ts`, `pagination.ts`, `time.ts`, `tone.ts`, `tool-category-labels.ts` | small | | pure or `./prisma` only. `model-policy.ts`/`price-client.ts` need `getConfig().ingestUrl` | move |
| `prisma.ts` | 62 | `getPrisma`, `getAllRunsPrisma` | `requireEnv('DATABASE_URL')`; caches under `globalThis._prismaGuarded`/`_prismaAllRuns` (NOT `_prisma`; see `apps/web/AGENTS.md` trap) | re-home into `packages/db` with the `DATABASE_URL` passed in; **keep the distinct cache keys** |
| `s3.ts` | 54 | `getS3Client`, `streamTranscript` | `getConfig()` S3 vars | move; needed for transcript tools |
| `roles.ts` | 225 | guards | `next/navigation`, `./auth`, `./prisma`, `./grant-policy` | **must be split**: pure decision functions (below) move, `notFound()/redirect()` wrappers stay in web |
| `audit.ts` | 84 | `writeAuditLog`, `normalizeJustification` | `next/headers` for ip/user-agent, `logger`, request-context | split: `writeAuditLog(db, params, meta)` with explicit `{ip,userAgent}` moves; the `headers()` reader stays |
| `auth.ts` / `session-cookie.ts` / `cookie-names.ts` | | `currentUser`, cookies | `next/headers`, `next/navigation` | stays in web; MCP gets its own bearer principal resolver |
| `login-rate-limit.ts`, `request-meta.ts clientIp`, `api-logging.ts` | | | `getConfig()` / Next `NextResponse` | `clientIp` + limiter are generic; copy or move |
| `config.ts` (`getConfig`) | 70 | | web-specific zod schema (S3, GitHub, Jira, ...) | each app keeps its own `loadConfig()` per root CLAUDE.md |

Pure decision functions to extract from `roles.ts` (all depend only on a user shape and `PrismaClient`):
`isLeadOrAbove`, `canViewIndividuals`, `canRequestGrants`, `isOrgAdmin`, `hasActiveGrant` (takes a db already), `resolveOrgSessionAccess` (calls `getPrisma()` internally at `:215`; parametrise the db), plus new `resolveTeamAccess(user, slug) -> {teamId, role}|null` replacing `requireTeamRole` (`:30-63`) without `notFound()`.

### 3.3 Specific hazards

1. **The `run_kind` guard lives in the Prisma client wrapper and in views.** `getPrisma()` injects `runKind: 'INTERACTIVE'` on every `session` read; raw SQL reads `interactive_sessions` / `interactive_events`. If `apps/mcp` builds its own client with bare `createClient()`, **every aggregate silently includes CI/eval runs** (the documented 121-vs-115 sessions / $547.83-vs-$19.03 failure). It must use `withInteractiveOnly(createClient(...))`. `apps/web/test/run-kind-coverage.test.ts` scans `apps/web/src/lib` only (`LIB = ../src/lib`), so **moved query files fall out of its coverage**; point it at the new package dir in the same PR or the lint becomes vacuous. `run-kind-exempt:` comments must travel with the code.
2. **Privacy filters are inside queries, not at the gate.** `resolveTeamVisibility` (`team-queries.ts:93`), `orgVisibleUserIds` (`org-queries.ts:87`, plus inline copies at `:124,:149,:1604`) and `getMemberForTeam*.canViewStats/canViewTranscripts` implement the `VisibilityPolicy` flags. A tool that calls a lower-level query with an ad-hoc `userId` list would bypass them. Expose only the high-level functions, and take `visibleIds` from the resolver, never from tool arguments.
3. **Authorisation is in the page, not the query.** Queries like `getSession(userId, id)` and `getSessionOrgContext(id)` do no access check (the latter is documented "callers MUST gate", `sessions-queries.ts:537`). The gate sequence (guard -> resolve visibility -> access decision -> audit -> read) exists only as copy-pasted page code in ~12 places. Capture it once as an `access` module in the shared package and have web pages and MCP tools call it, otherwise the two will drift (the repo has history of exactly this: `/api/auth/token` vs `/api/auth/password`).
4. **Audit-on-render is implicit.** Team/org detail pages write `VIEW_SESSION`/`EXPORT_TEAM` as a side effect of rendering (2.1). A shared extraction that drops these changes the subject's `/me/settings/audit` feed. The extracted access function should return what must be audited, and callers must write it.
5. **Inline Prisma in pages** has no function to import: `me/sessions/[id]` (3 queries), `me/prs`, `me/grants`, `me/settings/tokens`, `org/governance`, `org/teams`, `org/security`, `org/search` facets, and the 7 admin list pages (2.1). Each needs extracting into a named function before an MCP tool can reuse it.
6. **Server actions embed validation and Prisma writes** (and `revalidatePath`, a Next API). Their `FormData` parsing is not reusable; extract `{input} -> result` domain functions (e.g. `approveGrant(db, actor, {id,hours})`) into the shared package and keep actions as thin adapters.
7. **Squashed-migration drift trap** applies to any new table/enum (section 1.5).
8. **Raw SQL typing**: `$queryRaw` results are hand-typed with `bigint` counts and `Number()` coercion at each call site; moving files preserves this, but any new MCP JSON output must serialise `BigInt` (JSON.stringify throws) and `Decimal`.
9. **Config**: web `getConfig()` requires S3 creds (min length 1) at first call; ingest `INGEST_URL` is optional for price data. `apps/mcp` needs its own `loadConfig()`.

### 3.4 Recommended placement

| New package | Contents | Notes |
|---|---|---|
| `packages/queries` (or `packages/data`) | all `*-queries.ts`, `projections.ts`, `scores.ts`, `visibility.ts`, `model-policy.ts`, `attribution-coverage.ts`, `search-queries.ts`, `sessions-queries.ts`, `s3.ts`, plus the `getPrisma/getAllRunsPrisma` accessors with `DATABASE_URL` injected | Depends on `packages/db`, `packages/schemas`. Mechanical move (imports of `./prisma` only). Web keeps thin re-exports (`export * from '@ai-agents-observability/queries'`) so page imports do not churn; move `run-kind-coverage.test.ts` and its `EXEMPT` scan with it |
| `packages/access` (or inside `queries`) | pure `Principal -> decision` functions: org role checks, `resolveTeamAccess`, `resolveOrgSessionAccess`, `hasActiveGrant`, grant policy, justification normaliser, `auditFor(decision)`; `writeAuditLog(db, params, meta)` | Must not import `next/*`. Web `roles.ts` becomes `notFound()`-wrappers around it; MCP wraps results into MCP errors |
| `packages/domain` / `packages/actions` | `{db, actor, input} -> Result` for each write in 2.3 (grants, roles, retention, jobs, model-policy, alerts, privacy, feedback, PR link) incl. their audit writes | Server actions and MCP tools both call these. Also fixes unaudited writes in one place |
| `packages/auth` | add `./server` subpath export without `keychain`; add OAuth server primitives (client registry, authorization code + PKCE, scoped access/refresh issuance, JWKS) or a sibling `packages/oauth` | keep issuance next to verification so web and MCP agree on claims |
| `packages/schemas` | MCP tool input/output zod schemas, role/scope constants (`SCOPES`, `scopeForRole`) | per root CLAUDE.md, definitions two workspaces must agree on go here |

Order of work that minimises risk: (1) move `prisma.ts`+guard and `*-queries.ts` mechanically with web re-exports and the coverage test moved; (2) split `roles.ts`/`audit.ts`; (3) extract inline-Prisma page queries; (4) extract action domain functions; (5) only then add `apps/mcp`.

---

## 4. Audit log and rate limiting

### 4.1 Audit log

| Aspect | Fact |
|---|---|
| Store | `audit_log` table (`AuditLog` model, `schema.prisma:230`); append-only by convention (no update/delete code paths found) |
| Writer | `writeAuditLog(params, db?)` in `web/lib/audit.ts:59`. Captures `ip` (`clientIp(headers)`) and `user-agent` from `next/headers` (returns nulls outside a request). **Never throws**: returns `true`/`false` and logs `audit.write_failed` |
| Fail-closed callers | only the two transcript routes (`api/org/transcripts/[id]:58`, `api/team/.../transcripts/[id]:67`): `await` and 503 if `false` |
| Fire-and-forget callers | everything else (`void writeAuditLog(...)`): page-render views, `shareSession`, `revokeShare`, `acknowledgeAlert`, `silenceRule`, stream start, compare. Awaited but result ignored: `requestGrant`, `approveGrant`, `revokeGrant`, role/retention/job/model-policy actions |
| Direct inserts bypassing the helper | `api/auth/device/poll/route.ts:120`, `api/auth/token/route.ts:97`, `api/me/delete/route.ts:27` (inside a `$transaction`), `apps/ingest/src/routes/admin.ts` (~`:107`), the judge runner (`JUDGE_READ_TRANSCRIPT`, in ingest) |
| Reader | subject-facing: `/me/settings/audit` -> `me-queries.ts getAuditLog` (rows where `targetUserId = me`, paginated); admin-facing: `/org/security` counts `EXPORT_*` (`security/page.tsx:88`). **No admin UI lists the full audit log**, and no actor-centric view exists |
| Gaps | unaudited writes: `saveProfile`, `savePrivacySettings`, `submitSessionFeedback`, `linkSessionPR`/`unlinkSessionPR`, all alert rule/channel actions except ack/silence, `/api/auth/logout`. `ADMIN_IMPERSONATE` and `EXPORT_ORG` are defined but have **no writer** in the web app (`EXPORT_ORG` appears only in a read filter and seed). No `client`/`channel` field, so rows cannot distinguish web from MCP; no `requestId` correlation; `justification` is a free-text string overloaded for structured data (e.g. `Approved grant, expires <iso>`) |
| Constraint | the `AuditAction` enum is Prisma-managed; each new value needs the init-migration edit **and** a `sql/migrations` catch-up file plus passing the parity test (`packages/db/AGENTS.md`, `0004_audit_action_catchup.sql`) |
| For MCP | add `MCP_*` actions (or reuse existing ones and add a nullable `client`/`via` column); route every tool through one wrapper that writes before returning data on sensitive reads (fail-closed, mirroring transcript routes) and records `client_id` + `jti`/request id. Existing actions (`VIEW_SESSION`, `VIEW_TRANSCRIPT`, etc.) should keep being written with identical semantics so the subject's feed in `/me/settings/audit` stays truthful |

### 4.2 Rate limiting

| Where | Mechanism | Limits | Weakness |
|---|---|---|---|
| `web/lib/login-rate-limit.ts` | in-process `Map`, failures only; `checkLoginRateLimit:78` (call before work) / `recordLoginFailure:102` / `resetLoginRateLimit:111` | **5 failures per 15 min per (ip,email)** (`MAX_FAILURES`, `:32`) and **20 per 15 min per email** across all IPs (`:34`). Success clears both keys. Cap 10,000 tracked keys, evicts oldest 10% when full. 429 + `Retry-After` | per-instance (no shared store; multi-replica multiplies limits); IP comes from `clientIp()` which trusts `X-Real-IP` when `TRUSTED_PROXY_COUNT` is unset (the shipped default), so the per-pair counter is bypassable; the per-email counter is the real bound and doubles as a cheap lockout DoS. Used by `/api/auth/password` and `/api/auth/token` only; **not** by `/api/auth/callback`, refresh, device start |
| `web/app/api/auth/device/poll/route.ts:37-54` | `Map<device_code, ts>`, 5s minimum interval | returns `{status:'pending'}` early | per-instance; keyed on a client-supplied value so a new code per request bypasses it (GitHub's own limits still apply) |
| `apps/ingest/src/middleware/rate-limit.ts` | fixed window per IP, 60s, **1000 req/window**, 10,000 IP cap, `Retry-After` | applied to `/v1/*` only (`app.ts:79`) | per-instance; XFF only trusted with `TRUSTED_PROXY_COUNT` |
| Web API routes (`/api/me/*`, `/api/org/*`, `/api/team/*`) | **none** | | transcript, export and report endpoints are unthrottled |
| For MCP | `/register`, `/authorize`, `/token`, and every tool call need limits. Reuse the shape of `login-rate-limit.ts` but key on `client_id` and `sub` as well as IP; if more than one replica is planned, Postgres-backed counters (the stack has no Redis) or a documented single-replica constraint. Per-tool budgets for expensive reads (`org-queries` full-org aggregates, transcript streaming, `me/export` which loops all pages) |

### 4.3 Open questions for the design

1. Should MCP access tokens be JWTs (reuse `issueAccessToken` + keys, stateless, 8h today) or opaque rows in `auth_tokens` (revocable, needs scope/client columns and a schema change)? JWT-with-short-TTL plus opaque refresh needs the fewest schema changes but requires `aud`/`scope`/`iss`/`kid` and sharing the signing key with web.
2. Is `GITHUB_ALLOWED_ORG` to be enforced at MCP authorize (currently only enforced on device flow)?
3. Should MCP expose `shareSession`, `savePrivacySettings`, `setOrgRole`, `approveGrant`, `addChannel`, `/api/me/delete`, `setTeamRetention`, `updateJobConfig` at all, or require out-of-band confirmation? (They are the PRIVILEGE/DESTRUCTIVE rows in 2.3.)
4. Transcript tools: stream (NDJSON) vs bounded text? Redaction is applied at write time (`packages/redaction`), but cross-user reads are the most sensitive surface, so mirror the fail-closed audit.
5. Do `HOOK` tokens ever authenticate MCP? Recommended no.
