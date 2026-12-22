import { WEB_CHANNEL } from '@ai-agents-observability/access';
import { describe, expect, it, vi } from 'vitest';

import {
  type ActionCtx,
  approveAllPending,
  approveGrant,
  cancelAccountDeletion,
  requestAccountDeletion,
  requestGrant,
  revokeGrant,
  setOrgRole,
  setTeamRetention,
  setTeamRole,
  webActionPolicy,
  wouldOrphanAdmins,
} from '../src';

type Row = Record<string, unknown>;

type Opts = {
  /** Live role row for the FOR NO KEY UPDATE actor read; null = no such user. */
  actor?: { orgRole: string; deactivatedAt?: Date | null } | null;
  /** Rows returned by the admin FOR UPDATE lock. */
  admins?: { id: string }[];
  /** Row returned by the target FOR UPDATE read. */
  target?: { orgRole: string } | null;
  pending?: Row[];
  grant?: Row | null;
  updateCount?: number;
  /** Users with a pending deletion request. */
  leaving?: string[];
  /** User ids that exist (default: LIVE). */
  users?: string[];
};

const ACTOR = '00000000-0000-4000-8000-0000000000a1';
const OTHER = '00000000-0000-4000-8000-0000000000b2';
const SESSION = '00000000-0000-4000-8000-0000000000c3';
const LIVE = [ACTOR, OTHER, 'u9'];

function harness(opts: Opts = {}, policy = webActionPolicy()) {
  const audits: Row[] = [];
  const calls: string[] = [];
  const tx = {
    $queryRaw: vi.fn(async (strings: TemplateStringsArray) => {
      const sql = strings.join('?');
      calls.push(sql.replace(/\s+/g, ' ').trim());
      if (sql.includes("org_role = 'ORG_ADMIN'")) {
        return opts.admins ?? [{ id: ACTOR }];
      }
      if (
        sql.includes('WHERE id =') &&
        sql.includes('FOR NO KEY UPDATE') &&
        !sql.includes('deactivated_at')
      ) {
        return opts.target === null ? [] : [opts.target ?? { orgRole: 'MEMBER' }];
      }
      const a = opts.actor === undefined ? { orgRole: 'ORG_ADMIN' } : opts.actor;
      return a ? [{ deactivatedAt: null, ...a }] : [];
    }),
    accessGrant: {
      create: vi.fn(async () => ({ id: 'g-new' })),
      findFirst: vi.fn(async () => (opts.grant === undefined ? null : opts.grant)),
      findMany: vi.fn(async () => opts.pending ?? []),
      updateMany: vi.fn(async (_a: { data: Row; where: Row }) => ({
        count: opts.updateCount ?? 1,
      })),
    },
    auditLog: {
      create: vi.fn(async ({ data }: { data: Row }) => {
        audits.push(data);
      }),
    },
    deletionRequest: {
      count: vi.fn(async ({ where }: { where: { userId: string } }) =>
        (opts.leaving ?? []).includes(where.userId) ? 1 : 0,
      ),
      create: vi.fn(async () => ({})),
      deleteMany: vi.fn(async () => ({ count: opts.updateCount ?? 1 })),
      findMany: vi.fn(async () => (opts.leaving ?? []).map((userId) => ({ userId }))),
    },
    session: {
      findFirst: vi.fn(async (a: { where: { sessionId: string } }) =>
        a.where.sessionId === SESSION ? { userId: OTHER } : null,
      ),
    },
    team: {
      findUnique: vi.fn(async () => ({ retentionDays: null })),
      updateMany: vi.fn(async () => ({ count: opts.updateCount ?? 1 })),
    },
    teamMember: {
      findFirst: vi.fn(async () => ({ roleInTeam: 'MEMBER' })),
      updateMany: vi.fn(async () => ({ count: opts.updateCount ?? 1 })),
    },
    user: {
      findFirst: vi.fn(async (a: { where: { id: string } }) =>
        (opts.users ?? LIVE).includes(a.where.id) ? { id: a.where.id } : null,
      ),
      findMany: vi.fn(async (a: { where: { id: { in: string[] } } }) =>
        a.where.id.in.filter((id) => (opts.users ?? LIVE).includes(id)).map((id) => ({ id })),
      ),
      update: vi.fn(async () => ({})),
    },
  };
  const db = { $transaction: vi.fn(async (fn: (t: typeof tx) => unknown) => fn(tx)) };
  const ctx = {
    actor: { channel: WEB_CHANNEL, userId: ACTOR },
    allRunsDb: () => db,
    db,
    meta: { ip: '1.2.3.4', userAgent: 'ua' },
    now: () => new Date('2026-01-01T00:00:00Z'),
    policy,
  } as unknown as ActionCtx;
  return { audits, calls, ctx, tx };
}

const mcpPolicy = () => ({ ...webActionPolicy(), allowOrgAdminPromotion: false });

describe('live in-transaction role re-check (F8)', () => {
  it('refuses a demoted actor and writes nothing', async () => {
    const h = harness({ actor: { orgRole: 'MEMBER' }, grant: { granteeUserId: OTHER } });
    const r = await approveGrant(h.ctx, { id: 'g1' });
    expect(r).toMatchObject({ code: 'forbidden', ok: false });
    expect(h.tx.accessGrant.updateMany).not.toHaveBeenCalled();
    expect(h.audits).toHaveLength(0);
    expect(h.calls[0]).toContain('FOR NO KEY UPDATE');
  });

  it('refuses a deactivated actor', async () => {
    const h = harness({ actor: { deactivatedAt: new Date(), orgRole: 'ORG_ADMIN' } });
    expect(await revokeGrant(h.ctx, { id: 'g1' })).toMatchObject({ code: 'forbidden' });
  });

  it('requestGrant needs ORG_ADMIN or INVESTIGATOR live', async () => {
    const ok = harness({ actor: { orgRole: 'INVESTIGATOR' } });
    const input = { justification: 'audit', scope: 'USER_SESSIONS' as const, targetUserId: OTHER };
    expect(await requestGrant(ok.ctx, input)).toMatchObject({ ok: true });
    expect(ok.audits[0]).toMatchObject({ action: 'GRANT_REQUESTED' });
    const no = harness({ actor: { orgRole: 'VIEWER_AGGREGATE' } });
    expect(await requestGrant(no.ctx, input)).toMatchObject({ code: 'forbidden' });
    expect(no.tx.accessGrant.create).not.toHaveBeenCalled();
  });

  it('requestGrant answers identically for live and missing target users (no FK oracle)', async () => {
    const MISSING = '00000000-0000-4000-8000-0000000000ee';
    const input = (t: string) => ({
      justification: 'audit',
      scope: 'USER_SESSIONS' as const,
      targetUserId: t,
    });
    const live = harness({ actor: { orgRole: 'ORG_ADMIN' } });
    const gone = harness({ actor: { orgRole: 'ORG_ADMIN' } });
    const a = await requestGrant(live.ctx, input(OTHER));
    const b = await requestGrant(gone.ctx, input(MISSING));
    expect(b).toEqual(a);
    // Same work: one grant row and one GRANT_REQUESTED row each.
    expect(gone.tx.accessGrant.create).toHaveBeenCalledTimes(1);
    expect(gone.audits).toHaveLength(1);
    expect(live.audits[0]).toMatchObject({ targetUserId: OTHER });
    // The audit row never points at a missing user (its FK would fail).
    expect(gone.audits[0]).toMatchObject({ action: 'GRANT_REQUESTED', targetUserId: null });
  });

  it('requestGrant keeps legacy validation messages', async () => {
    const h = harness();
    expect(await requestGrant(h.ctx, { justification: 'x', scope: 'USER_SESSIONS' })).toEqual({
      code: 'invalid_input',
      message: 'Justification must be at least 3 characters.',
      ok: false,
    });
    expect(
      await requestGrant(h.ctx, { justification: 'abc', scope: 'SINGLE_SESSION' }),
    ).toMatchObject({
      message: 'Single-session scope requires a target session id.',
    });
    expect(h.tx.accessGrant.create).not.toHaveBeenCalled();
  });
});

describe('grant approval', () => {
  const pendingGrant = {
    granteeUserId: OTHER,
    id: 'g1',
    targetSessionId: null,
    targetUserId: 'u9',
  };

  it("approves another user's request and audits in the transaction", async () => {
    const h = harness({ grant: pendingGrant });
    const r = await approveGrant(h.ctx, { hours: 24, id: 'g1' });
    expect(r.ok).toBe(true);
    expect(h.audits).toHaveLength(1);
    expect(h.audits[0]).toMatchObject({ action: 'GRANT_APPROVED', actorUserId: ACTOR });
    expect(h.tx.accessGrant.updateMany.mock.calls[0]?.[0].data.expiresAt).toEqual(
      new Date('2026-01-02T00:00:00Z'),
    );
  });

  it('REFUSES self-approval and records an audited denial', async () => {
    const h = harness({ grant: { ...pendingGrant, granteeUserId: ACTOR } });
    const r = await approveGrant(h.ctx, { id: 'g1' });
    expect(r).toMatchObject({ code: 'self_action_refused', ok: false });
    expect(h.tx.accessGrant.updateMany).not.toHaveBeenCalled();
    expect(h.audits).toHaveLength(1);
    expect(String(h.audits[0]?.justification)).toMatch(/^Refused: self-approval/);
  });

  it('refuses self-approval over mcp too (audit row carries the mcp context)', async () => {
    const h = harness({ grant: { ...pendingGrant, granteeUserId: ACTOR } }, mcpPolicy());
    (h.ctx.actor as { channel: unknown }).channel = {
      clientId: 'c1',
      familyId: 'f',
      jti: 'j',
      kind: 'mcp',
      scopes: new Set(),
    };
    expect(await approveGrant(h.ctx, { id: 'g1' })).toMatchObject({ code: 'self_action_refused' });
    expect(h.audits[0]).toHaveProperty('context');
    // F2: the refusal is its own action, not a phantom request, and it commits.
    expect(h.audits[0]).toMatchObject({ action: 'GRANT_DENIED' });
    expect(h.audits.some((a) => a.action === 'GRANT_REQUESTED')).toBe(false);
  });

  it('accepts exactly maxGrantHours', async () => {
    const h = harness({ grant: pendingGrant });
    await approveGrant(h.ctx, { hours: 720, id: 'g1' });
    expect(h.tx.accessGrant.updateMany.mock.calls[0]?.[0].data.expiresAt).toEqual(
      new Date(Date.UTC(2026, 0, 1) + 720 * 3_600_000),
    );
  });

  it('REJECTS hours above maxGrantHours (F8), writing nothing', async () => {
    const h = harness({ grant: pendingGrant, pending: [pendingGrant] });
    expect(await approveGrant(h.ctx, { hours: 721, id: 'g1' })).toEqual({
      code: 'invalid_input',
      message: "Grant duration can't exceed 720 hours.",
      ok: false,
    });
    expect(await approveAllPending(h.ctx, { hours: 100000 })).toMatchObject({
      code: 'invalid_input',
      ok: false,
    });
    expect(h.tx.accessGrant.updateMany).not.toHaveBeenCalled();
    expect(h.audits).toHaveLength(0);
  });

  it('defaults to 48h and reports a stale grant as conflict', async () => {
    const h = harness({ grant: pendingGrant });
    await approveGrant(h.ctx, { id: 'g1' });
    expect(h.tx.accessGrant.updateMany.mock.calls[0]?.[0].data.expiresAt).toEqual(
      new Date('2026-01-03T00:00:00Z'),
    );
    const stale = harness({ grant: null });
    expect(await approveGrant(stale.ctx, { id: 'g1' })).toMatchObject({
      code: 'conflict',
      message: 'Grant is no longer pending — refresh and try again.',
    });
  });

  it("approveAll skips the actor's own pending requests and audits each approved one", async () => {
    const h = harness({
      pending: [
        { granteeUserId: ACTOR, id: 'own' },
        { granteeUserId: OTHER, id: 'a' },
        { granteeUserId: OTHER, id: 'b' },
      ],
    });
    const r = await approveAllPending(h.ctx, { hours: 720 });
    expect(r).toMatchObject({ ok: true, value: { approved: 2, skippedOwn: 1 } });
    const ids = h.tx.accessGrant.updateMany.mock.calls.map((c) => c[0].where.id);
    expect(ids).toEqual(['a', 'b']);
    // Deadlock avoidance (REVIEW-db m5): pending rows are read in a stable id order.
    expect(h.tx.accessGrant.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ orderBy: { id: 'asc' } }),
    );
    expect(h.audits).toHaveLength(2);
    expect(h.tx.accessGrant.updateMany.mock.calls[0]?.[0].data.expiresAt).toEqual(
      new Date(Date.UTC(2026, 0, 1) + 720 * 3_600_000),
    );
  });

  it('approveAll limits itself to the requests the approver was shown', async () => {
    const h = harness({ pending: [] });
    await approveAllPending(h.ctx, { hours: 48, ids: ['a', 'b'] });
    expect(h.tx.accessGrant.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { grantedAt: null, id: { in: ['a', 'b'] }, revokedAt: null },
      }),
    );
  });

  it('approveAll closes a dangling pending grant (erased target) and still approves the rest', async () => {
    const GONE = '00000000-0000-4000-8000-0000000000ee';
    const h = harness({
      pending: [
        { granteeUserId: OTHER, id: 'a', targetUserId: OTHER },
        { granteeUserId: OTHER, id: 'dangling', targetUserId: GONE },
        { granteeUserId: OTHER, id: 'b' },
      ],
    });
    const r = await approveAllPending(h.ctx, {});
    expect(r).toMatchObject({
      ok: true,
      value: { approved: 2, skippedMissingTarget: 1, skippedOwn: 0 },
    });
    expect(h.audits.map((x) => x.action).sort()).toEqual([
      'GRANT_APPROVED',
      'GRANT_APPROVED',
      'GRANT_REVOKED',
    ]);
    // No audit row points at the missing user.
    expect(h.audits.every((x) => x.targetUserId !== GONE)).toBe(true);
  });

  it('single approve and revoke of a dangling grant do not hit the audit FK', async () => {
    const GONE = '00000000-0000-4000-8000-0000000000ee';
    const g = { granteeUserId: OTHER, id: 'g1', targetUserId: GONE };
    const h = harness({ grant: g, users: [ACTOR, OTHER] });
    expect(await approveGrant(h.ctx, { id: 'g1' })).toMatchObject({ code: 'conflict', ok: false });
    expect(h.audits.every((x) => x.targetUserId !== GONE)).toBe(true);
    const r = harness({ grant: g, users: [ACTOR, OTHER] });
    expect(await revokeGrant(r.ctx, { id: 'g1' })).toMatchObject({ ok: true });
    expect(r.audits[0]).toMatchObject({ action: 'GRANT_REVOKED', targetUserId: null });
  });

  it('approveAll with only own requests approves nothing', async () => {
    const h = harness({ pending: [{ granteeUserId: ACTOR, id: 'own' }] });
    expect(await approveAllPending(h.ctx, {})).toMatchObject({ code: 'conflict', ok: false });
    expect(h.tx.accessGrant.updateMany).not.toHaveBeenCalled();
  });

  it('revoke audits GRANT_REVOKED', async () => {
    const h = harness({ grant: pendingGrant });
    expect(await revokeGrant(h.ctx, { id: 'g1' })).toMatchObject({ ok: true });
    expect(h.audits[0]).toMatchObject({ action: 'GRANT_REVOKED' });
  });
});

describe('single-session grants name the session owner in the audit log', () => {
  const single = { granteeUserId: 'u9', id: 'g1', targetSessionId: SESSION, targetUserId: null };

  it('on request, with the same answer when the session does not exist', async () => {
    const input = (targetSessionId: string) => ({
      justification: 'audit',
      scope: 'SINGLE_SESSION' as const,
      targetSessionId,
    });
    const real = harness();
    const fake = harness();
    const a = await requestGrant(real.ctx, input(SESSION));
    const b = await requestGrant(fake.ctx, input('00000000-0000-4000-8000-0000000000ff'));
    expect(b).toEqual(a);
    expect(real.audits[0]).toMatchObject({ targetSessionId: SESSION, targetUserId: OTHER });
    expect(fake.audits[0]).toMatchObject({ targetUserId: null });
  });

  it('on approve, bulk approve, refusal and revoke', async () => {
    const approve = harness({ grant: single });
    await approveGrant(approve.ctx, { id: 'g1' });
    const bulk = harness({ pending: [single] });
    await approveAllPending(bulk.ctx, {});
    const refused = harness({ grant: { ...single, granteeUserId: ACTOR } });
    await approveGrant(refused.ctx, { id: 'g1' });
    const revoked = harness({ grant: single });
    await revokeGrant(revoked.ctx, { id: 'g1' });
    expect([approve, bulk, refused, revoked].map((h) => h.audits[0])).toMatchObject([
      { action: 'GRANT_APPROVED', targetUserId: OTHER },
      { action: 'GRANT_APPROVED', targetUserId: OTHER },
      { action: 'GRANT_DENIED', targetUserId: OTHER },
      { action: 'GRANT_REVOKED', targetUserId: OTHER },
    ]);
  });
});

describe('last-admin guard (F4)', () => {
  it('wouldOrphanAdmins fires only when the target is the sole locked admin', () => {
    expect(wouldOrphanAdmins([{ id: ACTOR }], ACTOR)).toBe(true);
    expect(wouldOrphanAdmins([{ id: ACTOR }, { id: OTHER }], ACTOR)).toBe(false);
    expect(wouldOrphanAdmins([{ id: ACTOR }], OTHER)).toBe(false);
  });
});

describe('setOrgRole', () => {
  it('locks admins FOR NO KEY UPDATE (not FOR UPDATE: F3) and audits the change', async () => {
    const h = harness({ admins: [{ id: ACTOR }], target: { orgRole: 'MEMBER' } });
    const r = await setOrgRole(h.ctx, { role: 'INVESTIGATOR', userId: OTHER });
    expect(r).toMatchObject({ ok: true });
    expect(h.calls[0]).toMatch(/ORG_ADMIN.*ORDER BY id FOR NO KEY UPDATE/);
    expect(h.calls.join('\n')).not.toMatch(/FOR UPDATE/);
    // lock order: admins (by id), then the target row.
    expect(h.calls[1]).toMatch(/WHERE id = .* FOR NO KEY UPDATE/);
    expect(h.tx.user.update).toHaveBeenCalledWith({
      data: { orgRole: 'INVESTIGATOR' },
      where: { id: OTHER },
    });
    expect(h.audits[0]).toMatchObject({
      action: 'ROLE_GRANT',
      justification: 'Set org role to INVESTIGATOR (was MEMBER)',
    });
  });

  it('refuses when the actor is no longer a locked admin', async () => {
    const h = harness({ admins: [{ id: OTHER }] });
    expect(await setOrgRole(h.ctx, { role: 'MEMBER', userId: OTHER })).toMatchObject({
      code: 'forbidden',
    });
    expect(h.tx.user.update).not.toHaveBeenCalled();
  });

  it('refuses self role change on web with the legacy message', async () => {
    const h = harness({ admins: [{ id: ACTOR }, { id: OTHER }], target: { orgRole: 'ORG_ADMIN' } });
    expect(await setOrgRole(h.ctx, { role: 'MEMBER', userId: ACTOR })).toEqual({
      code: 'self_action_refused',
      message: "You can't remove your own admin role — ask another admin.",
      ok: false,
    });
    expect(h.tx.user.update).not.toHaveBeenCalled();
  });

  it('enforces the last-admin guard under the lock', async () => {
    const h = harness(
      { admins: [{ id: ACTOR }], target: { orgRole: 'ORG_ADMIN' } },
      { ...webActionPolicy(), allowSelfRoleChange: true },
    );
    expect(await setOrgRole(h.ctx, { role: 'MEMBER', userId: ACTOR })).toMatchObject({
      code: 'last_admin',
      ok: false,
    });
    expect(h.tx.user.update).not.toHaveBeenCalled();
    expect(h.audits).toHaveLength(0);
  });

  it('allows demoting another admin while one remains', async () => {
    const h = harness({ admins: [{ id: ACTOR }, { id: OTHER }], target: { orgRole: 'ORG_ADMIN' } });
    expect(await setOrgRole(h.ctx, { role: 'MEMBER', userId: OTHER })).toMatchObject({ ok: true });
  });

  it('does not count an admin who asked to be deleted as remaining', async () => {
    const h = harness({
      admins: [{ id: ACTOR }, { id: OTHER }],
      leaving: [ACTOR],
      target: { orgRole: 'ORG_ADMIN' },
    });
    expect(await setOrgRole(h.ctx, { role: 'MEMBER', userId: OTHER })).toMatchObject({
      code: 'last_admin',
      message: expect.stringContaining('asked for their account to be deleted'),
    });
    expect(h.tx.user.update).not.toHaveBeenCalled();
  });

  it('honours the mcp policy: no ORG_ADMIN promotion, no changing an admin', async () => {
    const promote = harness({ target: { orgRole: 'MEMBER' } }, mcpPolicy());
    expect(await setOrgRole(promote.ctx, { role: 'ORG_ADMIN', userId: OTHER })).toMatchObject({
      code: 'policy_denied',
    });
    const demote = harness(
      { admins: [{ id: ACTOR }, { id: OTHER }], target: { orgRole: 'ORG_ADMIN' } },
      mcpPolicy(),
    );
    expect(await setOrgRole(demote.ctx, { role: 'MEMBER', userId: OTHER })).toMatchObject({
      code: 'policy_denied',
    });
    expect(promote.tx.user.update).not.toHaveBeenCalled();
    expect(demote.tx.user.update).not.toHaveBeenCalled();
  });

  it('rejects an unassignable role and a missing target', async () => {
    const bad = harness();
    expect(await setOrgRole(bad.ctx, { role: 'NOPE' as never, userId: OTHER })).toMatchObject({
      code: 'invalid_input',
      message: 'Choose a valid role.',
    });
    const missing = harness({ target: null });
    expect(await setOrgRole(missing.ctx, { role: 'MEMBER', userId: OTHER })).toMatchObject({
      code: 'conflict',
    });
  });
});

describe('setTeamRole', () => {
  it('sets a role and audits with the team target', async () => {
    const h = harness();
    expect(await setTeamRole(h.ctx, { role: 'LEAD', teamId: 't1', userId: OTHER })).toMatchObject({
      ok: true,
    });
    expect(h.tx.teamMember.updateMany).toHaveBeenCalledWith({
      data: { roleInTeam: 'LEAD' },
      where: { leftAt: null, teamId: 't1', user: { deactivatedAt: null }, userId: OTHER },
    });
    expect(h.audits[0]).toMatchObject({
      action: 'ROLE_GRANT',
      justification: 'Set team role to LEAD (was MEMBER)',
      targetTeamId: 't1',
    });
  });

  it('refuses making yourself LEAD (F15), on web policy', async () => {
    const h = harness();
    expect(await setTeamRole(h.ctx, { role: 'LEAD', teamId: 't1', userId: ACTOR })).toMatchObject({
      code: 'self_action_refused',
    });
    expect(h.tx.teamMember.updateMany).not.toHaveBeenCalled();
    expect(h.audits).toHaveLength(0);
  });

  it('rejects MAINTAINER and reports a missing member as conflict', async () => {
    const h = harness();
    expect(
      await setTeamRole(h.ctx, { role: 'MAINTAINER', teamId: 't1', userId: OTHER }),
    ).toMatchObject({ code: 'invalid_input', message: 'Missing member or role.' });
    const none = harness({ updateCount: 0 });
    expect(
      await setTeamRole(none.ctx, { role: 'LEAD', teamId: 't1', userId: OTHER }),
    ).toMatchObject({
      code: 'conflict',
      message: 'Active member not found — refresh and try again.',
    });
    expect(none.audits).toHaveLength(0);
  });

  it('re-checks the actor live', async () => {
    const h = harness({ actor: { orgRole: 'MEMBER' } });
    expect(await setTeamRole(h.ctx, { role: 'LEAD', teamId: 't1', userId: OTHER })).toMatchObject({
      code: 'forbidden',
    });
  });
});

describe('setTeamRetention', () => {
  it('sets, clears and audits', async () => {
    const h = harness();
    expect(await setTeamRetention(h.ctx, { retentionDays: 90, teamId: 't1' })).toMatchObject({
      ok: true,
      value: { retentionDays: 90 },
    });
    expect(h.audits[0]).toMatchObject({
      action: 'RETENTION_OVERRIDE_CHANGED',
      justification: 'Set retention override to 90 days (was the global default)',
    });
    const c = harness();
    await setTeamRetention(c.ctx, { retentionDays: null, teamId: 't1' });
    expect(c.audits[0]?.justification).toBe(
      'Cleared retention override (revert to global default) (was the global default)',
    );
  });

  it('enforces the policy floor and whole numbers', async () => {
    const h = harness({}, { ...webActionPolicy(), minRetentionDays: 30 });
    expect(await setTeamRetention(h.ctx, { retentionDays: 7, teamId: 't1' })).toMatchObject({
      code: 'invalid_input',
      message: 'Retention must be a whole number of days (30 or more).',
    });
    expect(await setTeamRetention(h.ctx, { retentionDays: 1.5, teamId: 't1' })).toMatchObject({
      code: 'invalid_input',
    });
    expect(h.tx.team.updateMany).not.toHaveBeenCalled();
  });

  it('reports a missing team as conflict without auditing', async () => {
    const h = harness({ updateCount: 0 });
    expect(await setTeamRetention(h.ctx, { retentionDays: 5, teamId: 't1' })).toMatchObject({
      code: 'conflict',
    });
    expect(h.audits).toHaveLength(0);
  });
});

describe('requestAccountDeletion', () => {
  it('creates the request and DELETE_REQUEST audit in one transaction', async () => {
    const h = harness({ actor: { orgRole: 'MEMBER' } });
    expect(await requestAccountDeletion(h.ctx, { reason: 'bye' })).toMatchObject({ ok: true });
    expect(h.tx.deletionRequest.create).toHaveBeenCalledWith({
      data: { reason: 'bye', userId: ACTOR },
    });
    expect(h.audits[0]).toMatchObject({
      action: 'DELETE_REQUEST',
      ip: '1.2.3.4',
      justification: 'User requested data deletion',
      targetUserId: ACTOR,
    });
    expect(h.ctx.db.$transaction).toHaveBeenCalledTimes(1);
  });

  it('refuses the last active org admin and writes nothing', async () => {
    const h = harness({ admins: [{ id: ACTOR }] });
    expect(await requestAccountDeletion(h.ctx)).toMatchObject({ code: 'last_admin', ok: false });
    expect(h.tx.deletionRequest.create).not.toHaveBeenCalled();
    expect(h.audits).toHaveLength(0);
  });

  it('does not count an admin who already asked to be deleted as staying', async () => {
    const h = harness({ admins: [{ id: ACTOR }, { id: OTHER }], leaving: [OTHER] });
    expect(await requestAccountDeletion(h.ctx)).toMatchObject({ code: 'last_admin', ok: false });
    expect(h.tx.deletionRequest.create).not.toHaveBeenCalled();
    // Someone who is not an admin can still leave.
    const m = harness({
      actor: { orgRole: 'MEMBER' },
      admins: [{ id: OTHER }],
      leaving: [OTHER],
    });
    expect(await requestAccountDeletion(m.ctx)).toMatchObject({ ok: true });
  });

  it('refuses a second request while one is pending', async () => {
    const h = harness({ actor: { orgRole: 'MEMBER' }, leaving: [ACTOR] });
    expect(await requestAccountDeletion(h.ctx)).toMatchObject({ code: 'conflict', ok: false });
    expect(h.audits).toHaveLength(0);
  });

  it('defaults the reason and refuses a deactivated user', async () => {
    const h = harness({ admins: [{ id: ACTOR }, { id: OTHER }] });
    await requestAccountDeletion(h.ctx);
    expect(h.tx.deletionRequest.create).toHaveBeenCalledWith({
      data: { reason: 'user_requested', userId: ACTOR },
    });
    const gone = harness({ actor: { deactivatedAt: new Date(), orgRole: 'MEMBER' } });
    expect(await requestAccountDeletion(gone.ctx)).toMatchObject({ code: 'forbidden' });
    expect(gone.tx.deletionRequest.create).not.toHaveBeenCalled();
  });

  it('rolls back (propagates) when the in-tx audit fails', async () => {
    const h = harness({ actor: { orgRole: 'MEMBER' } });
    h.tx.auditLog.create.mockRejectedValueOnce(new Error('db down'));
    await expect(requestAccountDeletion(h.ctx)).rejects.toThrow('db down');
  });
});

describe('cancelAccountDeletion', () => {
  it('drops only the pending request of the actor and says so in the audit log', async () => {
    const h = harness({ actor: { orgRole: 'MEMBER' } });
    expect(await cancelAccountDeletion(h.ctx)).toMatchObject({ ok: true });
    expect(h.tx.deletionRequest.deleteMany).toHaveBeenCalledWith({
      where: { processedAt: null, userId: ACTOR },
    });
    expect(h.audits[0]).toMatchObject({
      action: 'DELETE_REQUEST',
      justification: expect.stringContaining('cancelled'),
      targetUserId: ACTOR,
    });
  });

  it('refuses when nothing is pending', async () => {
    const h = harness({ actor: { orgRole: 'MEMBER' }, updateCount: 0 });
    expect(await cancelAccountDeletion(h.ctx)).toMatchObject({ code: 'conflict', ok: false });
    expect(h.audits).toHaveLength(0);
  });
});
