import type { OrgRole, PrismaClient } from '@ai-agents-observability/db';
import type { AuditIntent } from './audit';
import { normalizeJustification } from './audit';
import { grantCovers } from './grant';
import type { AccessPath, Decision, Principal } from './principal';
import { allow, deny } from './principal';

export function isOrgAdmin(role: OrgRole): boolean {
  return role === 'ORG_ADMIN';
}

/** viewer_aggregate and above: everything except a plain MEMBER. */
export function isOrgViewer(role: OrgRole): boolean {
  return role !== 'MEMBER';
}

export function canViewIndividuals(role: OrgRole): boolean {
  // Investigators are deliberately NOT here — they reach individual sessions ONLY
  // through an active access grant (hasActiveGrant), never standing.
  return role === 'ORG_ADMIN';
}

/**
 * Who may *request* a time-boxed access grant (P9-003/P9-005): org_admins and
 * investigators (Audience B). viewer_aggregate cannot.
 *
 * TRUST RATIONALE — do not "simplify" investigator into standing individual
 * access. The project's posture (DESIGN_DOC §8/§11) requires access to another
 * person's session content to be requested-with-justification, org_admin-approved,
 * time-boxed, and visible to the viewed user. A standing role satisfies none of
 * these. Investigators therefore can only REQUEST grants; the grant (approved +
 * expiring + audited) is the access path, and when it expires `hasActiveGrant`
 * returns false and access reverts to aggregate-only with no code change.
 */
export function canRequestGrants(role: OrgRole): boolean {
  return role === 'ORG_ADMIN' || role === 'INVESTIGATOR';
}

export type OrgRoleNeed = 'admin' | 'viewer' | 'grant_requester';

const ROLE_CHECKS: Record<OrgRoleNeed, (role: OrgRole) => boolean> = {
  admin: isOrgAdmin,
  grant_requester: canRequestGrants,
  viewer: isOrgViewer,
};

/**
 * Org-level role gate (requireOrgAdmin / requireOrgViewer / requireGrantRequester).
 * A `null` principal is an unauthenticated caller. An insufficient role is
 * `not_found` — existence hiding, same as the web 404.
 */
export function resolveOrgAccess(
  p: Pick<Principal, 'orgRole'> | null,
  need: OrgRoleNeed,
): Decision<{ orgRole: OrgRole }> {
  if (!p) {
    return deny('unauthenticated');
  }
  if (!ROLE_CHECKS[need](p.orgRole)) {
    return deny('not_found');
  }
  return allow({ orgRole: p.orgRole }, need === 'viewer' ? 'viewer' : 'self');
}

/**
 * Whether `granteeId` holds an active, scope-covering access grant for the target
 * (P9-003, DESIGN_DOC §8.4). The active window (approved, not revoked, not
 * expired) is enforced in the query; `grantCovers` decides scope. An expired
 * grant is treated exactly like no grant.
 */
export async function hasActiveGrant(
  db: Pick<PrismaClient, 'accessGrant'>,
  target: { granteeId: string; targetSessionId?: string; targetUserId?: string },
): Promise<boolean> {
  const grants = await db.accessGrant.findMany({
    select: { scope: true, targetSessionId: true, targetUserId: true },
    where: {
      expiresAt: { gt: new Date() },
      grantedAt: { not: null },
      granteeUserId: target.granteeId,
      revokedAt: null,
    },
  });
  return grants.some((g) => grantCovers(g, target));
}

export function viewSessionIntent(
  actorUserId: string,
  t: { ownerUserId: string; sessionId: string },
): AuditIntent {
  return {
    action: 'VIEW_SESSION',
    actorUserId,
    targetSessionId: t.sessionId,
    targetUserId: t.ownerUserId,
  };
}

/**
 * How (if at all) `p` may view one other user's individual session (DESIGN_DOC
 * §8.4): 'admin' (standing org_admin; transcript content still needs the owner's
 * opt-in or a justification), 'grant' (an active, scope-covering access grant is
 * itself the authorization), or null (no access).
 */
export async function resolveOrgSessionAccess(
  db: Pick<PrismaClient, 'accessGrant'>,
  p: Pick<Principal, 'orgRole' | 'userId'>,
  t: { ownerUserId: string; sessionId: string },
): Promise<'admin' | 'grant' | null> {
  if (canViewIndividuals(p.orgRole)) {
    return 'admin';
  }
  // Any user (including a regular MEMBER) may reach a session via an active grant
  // — an admin-requested+approved grant or an owner-initiated share.
  if (
    await hasActiveGrant(db, {
      granteeId: p.userId,
      targetSessionId: t.sessionId,
      targetUserId: t.ownerUserId,
    })
  ) {
    return 'grant';
  }
  return null;
}

/** {@link resolveOrgSessionAccess} as a Decision that carries the VIEW_SESSION intent. */
export async function decideOrgSessionAccess(
  db: Pick<PrismaClient, 'accessGrant'>,
  p: Pick<Principal, 'orgRole' | 'userId'>,
  t: { ownerUserId: string; sessionId: string },
): Promise<Decision<'admin' | 'grant'>> {
  const access = await resolveOrgSessionAccess(db, p, t);
  if (!access) {
    return deny('forbidden');
  }
  const path: AccessPath = access === 'admin' ? 'admin_bypass' : 'grant';
  return allow(access, path, [viewSessionIntent(p.userId, t)]);
}

export type TranscriptContent =
  | { ok: true; audit: readonly AuditIntent[]; justification: string | null }
  | { ok: false; reason: 'justification_required' };

/**
 * Privacy rule for org transcript CONTENT after `resolveOrgSessionAccess`
 * succeeded (§8.4). The admin path needs the owner's `shareTranscriptsWithOrg`
 * opt-in OR a valid written justification; the grant path needs neither. The
 * justification is recorded on the row only when it was actually relied on (admin
 * reading a transcript that was not shared); grant reads are tied to the grant.
 * Callers map `justification_required` to 404 (route) or the justification form.
 */
export function decideOrgTranscriptContent(
  access: 'admin' | 'grant',
  t: {
    actorUserId: string;
    ownerSharesTranscriptsWithOrg: boolean;
    ownerUserId: string;
    rawJustification?: string | null;
    sessionId: string;
  },
): TranscriptContent {
  const justification = normalizeJustification(t.rawJustification);
  if (access === 'admin' && !t.ownerSharesTranscriptsWithOrg && !justification) {
    return { ok: false, reason: 'justification_required' };
  }
  return {
    audit: [
      {
        action: 'VIEW_TRANSCRIPT',
        actorUserId: t.actorUserId,
        justification:
          access === 'admin' && !t.ownerSharesTranscriptsWithOrg ? justification : null,
        targetSessionId: t.sessionId,
        targetUserId: t.ownerUserId,
      },
    ],
    justification,
    ok: true,
  };
}
