// The one scope rule for an access grant (P9-003). `packages/access` decides with it
// and `packages/queries` filters with it, and neither may import the other, so it
// lives here.

export type GrantScope = 'USER_SESSIONS' | 'SINGLE_SESSION';

export type GrantTarget = { targetSessionId?: string; targetUserId?: string };

/**
 * Whether a grant's scope covers the requested target. A `SINGLE_SESSION` grant
 * matches only its exact session; a `USER_SESSIONS` grant matches any session of
 * its target user (callers pass the session's owner as targetUserId).
 */
export function grantCovers(
  grant: { scope: GrantScope; targetSessionId: string | null; targetUserId: string | null },
  target: GrantTarget,
): boolean {
  if (grant.scope === 'SINGLE_SESSION') {
    return grant.targetSessionId != null && grant.targetSessionId === target.targetSessionId;
  }
  return grant.targetUserId != null && grant.targetUserId === target.targetUserId;
}
