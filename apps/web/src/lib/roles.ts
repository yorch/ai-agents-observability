import {
  canRequestGrants,
  canViewIndividuals,
  type Decision,
  getActiveTeamRole,
  hasActiveGrant as hasActiveGrantDecision,
  isLeadOrAbove,
  isOrgAdmin,
  isOrgViewer,
  type OrgRoleNeed,
  type Principal,
  LEAD_ROLES as PURE_LEAD_ROLES,
  resolveOrgAccess,
  resolveOrgSessionAccess as resolveOrgSessionAccessDecision,
  resolveTeamAccess,
  type TeamNeed,
  WEB_CHANNEL,
} from '@ai-agents-observability/access';
import type { OrgRole, PrismaClient, TeamRole, User } from '@ai-agents-observability/db';
import { notFound } from 'next/navigation';
import { currentUser, redirectToLogin } from './auth';
import { getPrisma } from './prisma';

// Thin web adapter over `@ai-agents-observability/access`. The decisions are pure
// and live there; this file owns the framework edges: reading the session
// (`currentUser`), redirecting to login, and mapping every refusal to a 404 so a
// route's existence is never revealed. Exports, signatures and behaviour are
// unchanged.

export type TeamContext = {
  role: TeamRole;
  teamId: string;
  teamName: string;
  teamSlug: string;
  user: User;
};

export const LEAD_ROLES: TeamRole[] = [...PURE_LEAD_ROLES];

export { canRequestGrants, canViewIndividuals, isLeadOrAbove, isOrgAdmin, isOrgViewer };

function principalOf(user: Pick<User, 'id' | 'orgRole'>): Principal {
  return { channel: WEB_CHANNEL, orgRole: user.orgRole, userId: user.id };
}

/** Web mapping of a refused decision: login redirect or a 404 (never a 403). */
async function unwrapOrNotFound<T>(d: Decision<T>): Promise<T> {
  if (d.ok) {
    return d.value;
  }
  if (d.reason === 'unauthenticated') {
    return redirectToLogin();
  }
  return notFound();
}

async function requireTeamRole(slug: string, need: TeamNeed): Promise<TeamContext> {
  const user = await currentUser();
  if (!user) {
    return redirectToLogin();
  }
  const access = await unwrapOrNotFound(
    await resolveTeamAccess(getPrisma(), principalOf(user), slug, need),
  );
  return { ...access, user };
}

/**
 * Asserts authenticated and holds lead or maintainer role in the given team
 * (org admins may view any team).
 * Redirects to /login (keeping the requested path as `next`) if unauthenticated; 404 if team missing or user is not a lead.
 */
export function requireTeamLead(slug: string): Promise<TeamContext> {
  return requireTeamRole(slug, 'lead');
}

/**
 * Asserts authenticated and is an active member of the team (any role).
 * Redirects to /login (keeping the requested path as `next`) if unauthenticated; 404 if team missing or user not a member.
 */
export function requireTeamMember(slug: string): Promise<TeamContext> {
  return requireTeamRole(slug, 'member');
}

/**
 * Returns the caller's role in a team, or null if not an active member.
 * Pure lookup — no redirect. Use for conditional rendering inside a page.
 */
export function getTeamRole(userId: string, teamId: string): Promise<TeamRole | null> {
  return getActiveTeamRole(getPrisma(), userId, teamId);
}

// ── Org-level role helpers ────────────────────────────────────────────────────

export type OrgContext = {
  orgRole: OrgRole;
  user: User;
};

async function requireOrgRole(need: OrgRoleNeed): Promise<OrgContext> {
  const user = await currentUser();
  const decision = resolveOrgAccess(user ? principalOf(user) : null, need);
  const { orgRole } = await unwrapOrNotFound(decision);
  // `unwrapOrNotFound` never returns for a null principal, so `user` is set here.
  return { orgRole, user: user as User };
}

/**
 * Asserts the caller has org_admin role.
 * Redirects to /login (keeping the requested path as `next`) if unauthenticated; 404 if insufficient role.
 */
export function requireOrgAdmin(): Promise<OrgContext> {
  return requireOrgRole('admin');
}

/**
 * Asserts the caller has org_admin or viewer_aggregate role.
 * Redirects to /login (keeping the requested path as `next`) if unauthenticated; 404 if insufficient role.
 */
export function requireOrgViewer(): Promise<OrgContext> {
  return requireOrgRole('viewer');
}

/** Asserts the caller may request access grants (org_admin or investigator). */
export function requireGrantRequester(): Promise<OrgContext> {
  return requireOrgRole('grant_requester');
}

/**
 * Whether `granteeId` holds an active, scope-covering access grant for the target
 * (P9-003, DESIGN_DOC §8.4). See `hasActiveGrant` in `@ai-agents-observability/access`.
 */
export function hasActiveGrant(
  db: Pick<PrismaClient, 'accessGrant'>,
  target: { granteeId: string; targetSessionId?: string; targetUserId?: string },
): Promise<boolean> {
  return hasActiveGrantDecision(db, target);
}

/**
 * How (if at all) `user` may view one other user's individual session: 'admin',
 * 'grant', or null (callers map to 404 page / 403 API). Pure decision (no
 * redirect/throw) so each caller controls its own response.
 */
export function resolveOrgSessionAccess(
  user: Pick<User, 'id' | 'orgRole'>,
  target: { ownerUserId: string; sessionId: string },
): Promise<'admin' | 'grant' | null> {
  return resolveOrgSessionAccessDecision(getPrisma(), principalOf(user), target);
}
