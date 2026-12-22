// Pure access-grant predicates (P9-003), kept free of any Prisma runtime import so
// they are unit-testable without the generated client. The DB query in roles.ts
// (hasActiveGrant) handles the "active" window; these document the
// activeness rule and re-export the scope rule.

// Scope coverage is defined once in packages/schemas; packages/access decides with it.
export { type GrantScope, type GrantTarget, grantCovers } from '@ai-agents-observability/schemas';

/**
 * A grant is active only when it has been approved (granted_at set), not revoked,
 * and not yet expired. An expired grant is indistinguishable from no grant.
 */
export function isGrantActive(
  grant: { expiresAt: Date | null; grantedAt: Date | null; revokedAt: Date | null },
  now: Date,
): boolean {
  return (
    grant.grantedAt !== null &&
    grant.revokedAt === null &&
    grant.expiresAt !== null &&
    grant.expiresAt > now
  );
}

export type GrantStatus = 'active' | 'declined' | 'expired' | 'pending' | 'revoked';

/** `declined` was closed before anyone approved it, so it never gave access. */
export function grantStatus(
  g: { expiresAt: Date | null; grantedAt: Date | null; revokedAt: Date | null },
  now: Date = new Date(),
): GrantStatus {
  if (g.revokedAt) {
    return g.grantedAt ? 'revoked' : 'declined';
  }
  if (!g.grantedAt) {
    return 'pending';
  }
  return isGrantActive(g, now) ? 'active' : 'expired';
}

// An active grant within this window of its expiry is surfaced as "expiring soon"
// (R8) — to the holder (/me/grants) and the approving admin (/admin/access-grants).
export const GRANT_EXPIRING_SOON_MS = 6 * 3_600_000;

/**
 * Whether an active grant is within GRANT_EXPIRING_SOON_MS of lapsing. Callers
 * gate on the grant being active first; this only checks the time window (null
 * expiry → not expiring).
 */
export function isGrantExpiringSoon(expiresAt: Date | null, now: Date = new Date()): boolean {
  return expiresAt !== null && expiresAt.getTime() - now.getTime() < GRANT_EXPIRING_SOON_MS;
}
