import { describe, expect, it, vi } from 'vitest';
import {
  canRequestGrants,
  canViewIndividuals,
  decideMemberTranscriptAccess,
  decideOrgRoleChange,
  decideOrgSessionAccess,
  decideOrgTranscriptContent,
  decideTeamRoleChange,
  grantCovers,
  isLeadOrAbove,
  isOrgAdmin,
  isOrgViewer,
  requireScope,
  resolveOrgAccess,
  resolveOrgSessionAccess,
  resolveTeamAccess,
  WEB_CHANNEL,
} from '../src';

const ORG_ROLES = ['MEMBER', 'VIEWER_AGGREGATE', 'INVESTIGATOR', 'ORG_ADMIN'] as const;
const TEAM_ROLES = ['MEMBER', 'LEAD', 'MAINTAINER'] as const;

describe('org role predicates', () => {
  it.each(ORG_ROLES)('%s', (role) => {
    expect(isOrgAdmin(role)).toBe(role === 'ORG_ADMIN');
    expect(isOrgViewer(role)).toBe(role !== 'MEMBER');
    expect(canViewIndividuals(role)).toBe(role === 'ORG_ADMIN');
    expect(canRequestGrants(role)).toBe(role === 'ORG_ADMIN' || role === 'INVESTIGATOR');
  });

  it('resolveOrgAccess: unauthenticated, 404 on insufficient role, allow otherwise', () => {
    expect(resolveOrgAccess(null, 'admin')).toEqual({ ok: false, reason: 'unauthenticated' });
    for (const role of ORG_ROLES) {
      expect(resolveOrgAccess({ orgRole: role }, 'admin').ok).toBe(role === 'ORG_ADMIN');
      expect(resolveOrgAccess({ orgRole: role }, 'viewer').ok).toBe(role !== 'MEMBER');
      expect(resolveOrgAccess({ orgRole: role }, 'grant_requester').ok).toBe(
        role === 'ORG_ADMIN' || role === 'INVESTIGATOR',
      );
    }
    expect(resolveOrgAccess({ orgRole: 'MEMBER' }, 'admin')).toEqual({
      ok: false,
      reason: 'not_found',
    });
  });
});

describe('isLeadOrAbove', () => {
  it.each(TEAM_ROLES)('%s', (r) => {
    expect(isLeadOrAbove(r)).toBe(r !== 'MEMBER');
  });
});

function teamDb(team: unknown, membership: unknown) {
  return {
    team: { findUnique: vi.fn(async () => team) },
    teamMember: { findUnique: vi.fn(async () => membership) },
  } as never;
}
const TEAM = { githubSlug: 'eng', id: 't1', name: 'Eng' };

describe('resolveTeamAccess: every org role x team role', () => {
  const needs = ['lead', 'lead_strict', 'member'] as const;
  for (const orgRole of ORG_ROLES) {
    for (const teamRole of [...TEAM_ROLES, null] as const) {
      for (const need of needs) {
        const isAdmin = orgRole === 'ORG_ADMIN';
        const roleOk = teamRole !== null && (need === 'member' || teamRole !== 'MEMBER');
        const bypass = isAdmin && need !== 'lead_strict';
        const expected = roleOk || bypass;
        it(`${orgRole} / ${teamRole ?? 'no membership'} / ${need} -> ${expected}`, async () => {
          const db = teamDb(TEAM, teamRole ? { leftAt: null, roleInTeam: teamRole } : null);
          const d = await resolveTeamAccess(db, { orgRole, userId: 'u1' }, 'eng', need);
          expect(d.ok).toBe(expected);
          if (d.ok) {
            expect(d.path).toBe(roleOk ? 'member_lead' : 'admin_bypass');
            expect(d.value.role).toBe(teamRole ?? 'LEAD');
          } else {
            expect(d.reason).toBe('not_found');
          }
        });
      }
    }
  }

  it('missing team is not_found even for an admin', async () => {
    const d = await resolveTeamAccess(
      teamDb(null, null),
      { orgRole: 'ORG_ADMIN', userId: 'u' },
      'x',
      'lead',
    );
    expect(d).toEqual({ ok: false, reason: 'not_found' });
  });

  it('a member who left the team has no role', async () => {
    const db = teamDb(TEAM, { leftAt: new Date(), roleInTeam: 'LEAD' });
    const d = await resolveTeamAccess(db, { orgRole: 'MEMBER', userId: 'u' }, 'eng', 'lead');
    expect(d.ok).toBe(false);
  });

  it('member transcript rule: no admin bypass and needs the member opt-in', async () => {
    const lead = await resolveTeamAccess(
      teamDb(TEAM, { leftAt: null, roleInTeam: 'LEAD' }),
      { orgRole: 'MEMBER', userId: 'u' },
      'eng',
      'lead_strict',
    );
    expect(decideMemberTranscriptAccess(lead, { canViewTranscripts: true }).ok).toBe(true);
    expect(decideMemberTranscriptAccess(lead, { canViewTranscripts: false }).ok).toBe(false);
    expect(decideMemberTranscriptAccess(lead, null).ok).toBe(false);
    const admin = await resolveTeamAccess(
      teamDb(TEAM, null),
      { orgRole: 'ORG_ADMIN', userId: 'u' },
      'eng',
      'lead',
    );
    expect(decideMemberTranscriptAccess(admin, { canViewTranscripts: true }).ok).toBe(false);
  });
});

function grantDb(grants: unknown[]) {
  return { accessGrant: { findMany: vi.fn(async () => grants) } } as never;
}

describe('grantCovers', () => {
  it('single session matches only its session; user_sessions matches the owner', () => {
    const single = { scope: 'SINGLE_SESSION', targetSessionId: 's1', targetUserId: 'o' } as const;
    expect(grantCovers(single, { targetSessionId: 's1' })).toBe(true);
    expect(grantCovers(single, { targetSessionId: 's2', targetUserId: 'o' })).toBe(false);
    const user = { scope: 'USER_SESSIONS', targetSessionId: null, targetUserId: 'o' } as const;
    expect(grantCovers(user, { targetUserId: 'o' })).toBe(true);
    expect(grantCovers(user, { targetUserId: 'x' })).toBe(false);
    expect(grantCovers({ ...user, targetUserId: null }, {})).toBe(false);
  });
});

describe('resolveOrgSessionAccess / decideOrgSessionAccess', () => {
  const t = { ownerUserId: 'owner', sessionId: 's1' };

  it('admin has standing access and never queries grants', async () => {
    const db = grantDb([]);
    expect(await resolveOrgSessionAccess(db, { orgRole: 'ORG_ADMIN', userId: 'a' }, t)).toBe(
      'admin',
    );
    expect(
      (db as never as { accessGrant: { findMany: ReturnType<typeof vi.fn> } }).accessGrant.findMany,
    ).not.toHaveBeenCalled();
  });

  it.each(['MEMBER', 'VIEWER_AGGREGATE', 'INVESTIGATOR'] as const)(
    '%s needs a covering grant',
    async (orgRole) => {
      const p = { orgRole, userId: 'g' };
      expect(await resolveOrgSessionAccess(grantDb([]), p, t)).toBeNull();
      const covering = [{ scope: 'SINGLE_SESSION', targetSessionId: 's1', targetUserId: null }];
      expect(await resolveOrgSessionAccess(grantDb(covering), p, t)).toBe('grant');
      const other = [{ scope: 'SINGLE_SESSION', targetSessionId: 'zzz', targetUserId: null }];
      expect(await resolveOrgSessionAccess(grantDb(other), p, t)).toBeNull();
    },
  );

  it('decision carries the VIEW_SESSION intent and path', async () => {
    const d = await decideOrgSessionAccess(grantDb([]), { orgRole: 'ORG_ADMIN', userId: 'a' }, t);
    expect(d).toMatchObject({ ok: true, path: 'admin_bypass', value: 'admin' });
    expect(d.ok && d.audit).toEqual([
      { action: 'VIEW_SESSION', actorUserId: 'a', targetSessionId: 's1', targetUserId: 'owner' },
    ]);
    const denied = await decideOrgSessionAccess(grantDb([]), { orgRole: 'MEMBER', userId: 'm' }, t);
    expect(denied).toEqual({ ok: false, reason: 'forbidden' });
  });
});

describe('decideOrgTranscriptContent (privacy filters)', () => {
  const base = { actorUserId: 'a', ownerUserId: 'o', sessionId: 's' };

  it('admin + owner shares: allowed, no justification recorded', () => {
    const r = decideOrgTranscriptContent('admin', {
      ...base,
      ownerSharesTranscriptsWithOrg: true,
      rawJustification: 'a perfectly good reason',
    });
    expect(r.ok && r.audit[0]?.justification).toBeNull();
  });

  it('admin + not shared: needs a valid justification, which is recorded', () => {
    const none = decideOrgTranscriptContent('admin', {
      ...base,
      ownerSharesTranscriptsWithOrg: false,
    });
    expect(none).toEqual({ ok: false, reason: 'justification_required' });
    const short = decideOrgTranscriptContent('admin', {
      ...base,
      ownerSharesTranscriptsWithOrg: false,
      rawJustification: 'short',
    });
    expect(short.ok).toBe(false);
    const ok = decideOrgTranscriptContent('admin', {
      ...base,
      ownerSharesTranscriptsWithOrg: false,
      rawJustification: '  investigating incident 42  ',
    });
    expect(ok.ok && ok.audit[0]).toMatchObject({
      action: 'VIEW_TRANSCRIPT',
      justification: 'investigating incident 42',
    });
  });

  it('grant path needs no justification and records none', () => {
    const r = decideOrgTranscriptContent('grant', {
      ...base,
      ownerSharesTranscriptsWithOrg: false,
    });
    expect(r.ok && r.audit[0]?.justification).toBeNull();
  });
});

describe('role change policy', () => {
  const web = { allowOrgAdminPromotion: true, allowSelfRoleChange: false };
  const mcp = { allowOrgAdminPromotion: false, allowSelfRoleChange: false };

  it('web: admin promotion allowed, self demotion refused, self no-op allowed', () => {
    const c = { actorUserId: 'a', targetCurrentRole: 'MEMBER', targetUserId: 'b' } as const;
    expect(decideOrgRoleChange(web, { ...c, newRole: 'ORG_ADMIN' }).ok).toBe(true);
    expect(
      decideOrgRoleChange(web, {
        actorUserId: 'a',
        newRole: 'MEMBER',
        targetCurrentRole: 'ORG_ADMIN',
        targetUserId: 'a',
      }),
    ).toEqual({ ok: false, reason: 'self_role_change' });
    expect(
      decideOrgRoleChange(web, {
        actorUserId: 'a',
        newRole: 'ORG_ADMIN',
        targetCurrentRole: 'ORG_ADMIN',
        targetUserId: 'a',
      }).ok,
    ).toBe(true);
  });

  it('mcp: cannot set ORG_ADMIN nor change a current admin (F16)', () => {
    expect(
      decideOrgRoleChange(mcp, {
        actorUserId: 'a',
        newRole: 'ORG_ADMIN',
        targetCurrentRole: 'MEMBER',
        targetUserId: 'b',
      }),
    ).toEqual({ ok: false, reason: 'admin_promotion_not_allowed' });
    expect(
      decideOrgRoleChange(mcp, {
        actorUserId: 'a',
        newRole: 'MEMBER',
        targetCurrentRole: 'ORG_ADMIN',
        targetUserId: 'b',
      }),
    ).toEqual({ ok: false, reason: 'admin_target_not_allowed' });
    expect(
      decideOrgRoleChange(mcp, {
        actorUserId: 'a',
        newRole: 'INVESTIGATOR',
        targetCurrentRole: 'MEMBER',
        targetUserId: 'b',
      }).ok,
    ).toBe(true);
  });

  it('allowSelfRoleChange: true lifts only the self check', () => {
    expect(
      decideOrgRoleChange(
        { allowOrgAdminPromotion: true, allowSelfRoleChange: true },
        { actorUserId: 'a', newRole: 'MEMBER', targetCurrentRole: 'ORG_ADMIN', targetUserId: 'a' },
      ).ok,
    ).toBe(true);
  });

  it('rejects unassignable roles', () => {
    expect(
      decideOrgRoleChange(web, { actorUserId: 'a', newRole: 'BOGUS' as never, targetUserId: 'b' }),
    ).toEqual({ ok: false, reason: 'invalid_role' });
    expect(
      decideTeamRoleChange(web, { actorUserId: 'a', newRole: 'MAINTAINER', targetUserId: 'b' }),
    ).toEqual({ ok: false, reason: 'invalid_role' });
  });

  it('team role: self change refused for MEMBER and LEAD alike (F15)', () => {
    for (const newRole of ['MEMBER', 'LEAD'] as const) {
      expect(decideTeamRoleChange(web, { actorUserId: 'a', newRole, targetUserId: 'a' })).toEqual({
        ok: false,
        reason: 'self_role_change',
      });
      expect(decideTeamRoleChange(web, { actorUserId: 'a', newRole, targetUserId: 'b' }).ok).toBe(
        true,
      );
    }
    expect(
      decideTeamRoleChange(
        { allowSelfRoleChange: true },
        { actorUserId: 'a', newRole: 'LEAD', targetUserId: 'a' },
      ).ok,
    ).toBe(true);
  });
});

describe('requireScope', () => {
  it('web is never scope limited; mcp needs every scope', () => {
    expect(
      requireScope({ channel: WEB_CHANNEL, orgRole: 'MEMBER', userId: 'u' }, ['org:sessions']),
    ).toBeNull();
    const mcp = {
      channel: {
        clientId: 'c',
        familyId: 'f',
        jti: 'j',
        kind: 'mcp',
        scopes: new Set(['me:read']),
      },
      orgRole: 'MEMBER',
      userId: 'u',
    } as never;
    expect(requireScope(mcp, ['me:read'])).toBeNull();
    expect(requireScope(mcp, ['me:read', 'org:sessions'])).toBe('insufficient_scope');
  });
});
