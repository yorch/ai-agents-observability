// OAuth scopes for the MCP server (docs/mcp/DESIGN.md section 1.6).
//
// Scopes are an UPPER BOUND only. Effective permission is the token's scope AND the
// caller's live OrgRole/TeamRole at call time. `ORG_ADMIN` as a role implies no
// scope: an admin who consented only to `me:read` can only read their own data.
//
// This file is pure data so that apps/mcp (token verification, `tools/list`
// filtering), apps/web (the consent screen) and packages/oauth (refresh-family
// lifetimes) all agree on one definition.

export const SCOPES = [
  'me:read',
  'me:write',
  'me:privacy',
  'me:destructive',
  'team:read',
  'team:transcripts',
  'org:read',
  'org:sessions',
  'grants:request',
  'admin:read',
  'admin:write',
  'admin:privilege',
] as const;

export type Scope = (typeof SCOPES)[number];

/** Tier 1 = ordinary. Tier 2 = step-up: never remembered, short lifetimes, writes need web approval. */
export type Tier = 1 | 2;

/** The scope granted when an authorization request names none. */
export const DEFAULT_SCOPE: Scope = 'me:read';

export const SCOPE_TIER: Readonly<Record<Scope, Tier>> = {
  'admin:privilege': 2,
  'admin:read': 1,
  'admin:write': 1,
  'grants:request': 1,
  'me:destructive': 2,
  'me:privacy': 2,
  'me:read': 1,
  'me:write': 1,
  'org:read': 1,
  'org:sessions': 2,
  'team:read': 1,
  'team:transcripts': 2,
};

/** Short plain name, the first thing a person reads next to the box on the consent screen. */
export const SCOPE_TITLES: Readonly<Record<Scope, string>> = {
  'admin:privilege': 'Change roles, access and security settings',
  'admin:read': 'See admin settings',
  'admin:write': 'Change ordinary admin settings',
  'grants:request': 'Ask for access to other people\u2019s sessions',
  'me:destructive': 'Revoke your CLI tokens or delete your data',
  'me:privacy': 'Change what you share',
  'me:read': 'Read your own data',
  'me:write': 'Update your own profile and sessions',
  'org:read': 'See organisation-wide totals',
  'org:sessions': 'Read other people\u2019s sessions and transcripts',
  'team:read': 'See the teams you lead, including each member',
  'team:transcripts': 'Read your team members\u2019 transcripts',
};

/** Plain-language meaning, shown on the consent screen. Must name the most personal data it opens. */
export const SCOPE_DESCRIPTIONS: Readonly<Record<Scope, string>> = {
  'admin:privilege':
    'Change roles, approve or revoke access grants, set retention, run sensitive jobs, manage alert destinations and security alert rules',
  'admin:read': 'Read admin settings and configuration',
  'admin:write':
    'Change reversible, non-security admin configuration (alert rules, model policy, non-sensitive jobs)',
  'grants:request': 'List your own access grants and request a new one',
  'me:destructive': 'Revoke a CLI token or request deletion of your account data',
  'me:privacy': 'Change your privacy settings and share or revoke a session share',
  'me:read':
    'Read your sessions, full transcripts, transcript search, usage, settings and audit log',
  'me:write':
    'Make reversible changes to your own data (display name, feedback, pull request links)',
  'org:read': 'Read organisation-wide aggregates',
  'org:sessions':
    "Read another user's session detail and transcript, where your role or an access grant allows. Org admins also need it to list or search individual people's sessions",
  'team:read':
    "Read team totals, the named member list, and each member's sessions and usage, where they share them with the team",
  'team:transcripts': "Read a team member's transcript, where you lead the team and they opted in",
};

const SCOPE_SET: ReadonlySet<string> = new Set(SCOPES);

export function isScope(value: unknown): value is Scope {
  return typeof value === 'string' && SCOPE_SET.has(value);
}

export function scopeTier(scope: Scope): Tier {
  return SCOPE_TIER[scope];
}

export function isStepUpScope(scope: Scope): boolean {
  return SCOPE_TIER[scope] === 2;
}

/** The step-up (tier 2) scopes, in `SCOPES` order. */
export const STEP_UP_SCOPES: readonly Scope[] = SCOPES.filter((s) => SCOPE_TIER[s] === 2);

/** Highest tier among `scopes` (1 for an empty list). */
export function maxScopeTier(scopes: readonly Scope[]): Tier {
  return scopes.some(isStepUpScope) ? 2 : 1;
}

/**
 * Parse a space-delimited OAuth `scope` string. Unknown scopes are DROPPED, never
 * silently granted (section 1.4 step 6); duplicates collapse; order follows `SCOPES`.
 * An empty result means the caller should apply `DEFAULT_SCOPE`.
 */
export function parseScopeString(raw: string | null | undefined): Scope[] {
  if (!raw) {
    return [];
  }
  const requested = new Set(raw.split(/\s+/).filter(Boolean));
  return SCOPES.filter((s) => requested.has(s));
}

export function formatScopeString(scopes: Iterable<Scope>): string {
  const held = new Set(scopes);
  return SCOPES.filter((s) => held.has(s)).join(' ');
}

/** Token lifetimes in seconds (section 1.7). The lowest applicable refresh cap wins. */
export const TOKEN_LIFETIMES = {
  accessTtlSeconds: 600,
  refreshAbsoluteDefaultSeconds: 90 * 24 * 3600,
  refreshAbsoluteGithubOrgSeconds: 30 * 24 * 3600,
  refreshAbsoluteTier2Seconds: 8 * 3600,
  refreshSlidingSeconds: 30 * 24 * 3600,
} as const;

/** Absolute refresh-family lifetime for a set of scopes (section 1.7). */
export function refreshAbsoluteSeconds(
  scopes: readonly Scope[],
  opts: { githubAllowedOrgSet: boolean },
): number {
  let cap: number = TOKEN_LIFETIMES.refreshAbsoluteDefaultSeconds;
  if (opts.githubAllowedOrgSet) {
    cap = Math.min(cap, TOKEN_LIFETIMES.refreshAbsoluteGithubOrgSeconds);
  }
  if (scopes.some(isStepUpScope)) {
    cap = Math.min(cap, TOKEN_LIFETIMES.refreshAbsoluteTier2Seconds);
  }
  return cap;
}
