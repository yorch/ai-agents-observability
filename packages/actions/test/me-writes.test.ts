import type { PrismaClient } from '@ai-agents-observability/db';
import { describe, expect, it, vi } from 'vitest';

import { revokeHookToken } from '../src/cli-token';
import type { ActionCtx } from '../src/ctx';
import { webActionPolicy } from '../src/ctx';
import { unlinkSessionPR } from '../src/pr-link';
import { updatePrivacySettings } from '../src/privacy';
import { updateProfile } from '../src/profile';
import { lookupShareRecipient, revokeShare, shareSession } from '../src/share';

vi.mock('@ai-agents-observability/db', () => ({
  AuditAction: {
    GRANT_APPROVED: 'GRANT_APPROVED',
    GRANT_REQUESTED: 'GRANT_REQUESTED',
    GRANT_REVOKED: 'GRANT_REVOKED',
    HOOK_TOKEN_REVOKED: 'HOOK_TOKEN_REVOKED',
    PRIVACY_POLICY_CHANGED: 'PRIVACY_POLICY_CHANGED',
  },
  computePRRollup: vi.fn(),
  findUsersByEmail: async (
    tx: { user: { findMany: (a: unknown) => Promise<unknown[]> } },
    email: string,
  ) => tx.user.findMany({ email }),
  GrantScope: { SINGLE_SESSION: 'SINGLE_SESSION' },
  isUniqueViolation: (e: unknown) => (e as { code?: string })?.code === 'P2002',
  normalizeEmail: (raw: string) => raw.trim().toLowerCase() || null,
}));

const ME = '00000000-0000-4000-8000-000000000001';
const NOW = new Date('2026-01-01T00:00:00Z');

type Tx = Record<string, Record<string, ReturnType<typeof vi.fn>>>;

const lockSql: string[] = [];
const live = { deactivatedAt: null, orgRole: 'MEMBER' };

function ctxWith(
  txIn: Tx,
  channel: ActionCtx['actor']['channel'] = { kind: 'web' },
  actor: { deactivatedAt: Date | null; orgRole: string } | null = live,
): ActionCtx {
  const tx = {
    ...txIn,
    $queryRaw: vi.fn(async (strings: TemplateStringsArray) => {
      lockSql.push(strings.join('?').replace(/\s+/g, ' ').trim());
      return actor ? [actor] : [];
    }),
  } as unknown as Tx;
  const db = { $transaction: async (fn: (t: Tx) => unknown) => fn(tx) } as unknown as PrismaClient;
  return {
    actor: { channel, userId: ME },
    allRunsDb: () => db,
    db,
    meta: { ip: null, userAgent: null },
    now: () => NOW,
    policy: webActionPolicy(),
  };
}

const mcp = { clientId: 'c', jti: 'j', kind: 'mcp' } as unknown as ActionCtx['actor']['channel'];

describe('updatePrivacySettings', () => {
  it('audits a change with before/after in the same transaction', async () => {
    const tx = {
      auditLog: { create: vi.fn() },
      visibilityPolicy: { findUnique: vi.fn().mockResolvedValue(null), upsert: vi.fn() },
    };
    const out = await updatePrivacySettings(ctxWith(tx), { shareTranscriptsWithOrg: true });
    expect(out.ok && out.value.changed).toBe(true);
    const data = tx.auditLog.create.mock.calls[0]?.[0].data;
    expect(data.action).toBe('PRIVACY_POLICY_CHANGED');
    const j = JSON.parse(data.justification);
    expect(j.before.shareTranscriptsWithOrg).toBe(false);
    expect(j.after.shareTranscriptsWithOrg).toBe(true);
  });

  it('writes no audit row when nothing changes', async () => {
    const tx = {
      auditLog: { create: vi.fn() },
      visibilityPolicy: { findUnique: vi.fn().mockResolvedValue(null), upsert: vi.fn() },
    };
    const out = await updatePrivacySettings(ctxWith(tx), { shareMetadataWithOrg: true });
    expect(out.ok && out.value.changed).toBe(false);
    expect(tx.auditLog.create).not.toHaveBeenCalled();
  });

  it('adds a context row on mcp', async () => {
    const tx = {
      auditLog: { create: vi.fn() },
      visibilityPolicy: { findUnique: vi.fn().mockResolvedValue(null), upsert: vi.fn() },
    };
    await updatePrivacySettings(ctxWith(tx, mcp), { allowJudgeAnalysis: true });
    expect(tx.auditLog.create.mock.calls[0]?.[0].data.context.create.channel).toBe('MCP');
  });
});

describe('updateProfile', () => {
  const profileTx = (over: { current?: { displayName: string | null }; count?: number } = {}) => ({
    auditLog: {
      count: vi.fn().mockResolvedValue(over.count ?? 0),
      create: vi.fn(),
    },
    user: {
      findUnique: vi.fn().mockResolvedValue(over.current ?? { displayName: 'Old' }),
      update: vi.fn().mockImplementation(async ({ data }: { data: Record<string, unknown> }) => ({
        displayName: 'displayName' in data ? data.displayName : 'Old',
      })),
    },
  });

  it('rejects a long display name', async () => {
    const tx = profileTx();
    const a = await updateProfile(ctxWith(tx), { displayName: 'x'.repeat(121) });
    expect(!a.ok && a.message).toBe('Display name must be 120 characters or fewer.');
    expect(tx.user.update).not.toHaveBeenCalled();
  });

  // Owner decision: nobody edits their own address, because nothing checks that they own it.
  it('never writes an email, on any channel, even when one is smuggled in', async () => {
    for (const channel of [{ kind: 'web' } as const, mcp]) {
      const tx = profileTx();
      const input = { displayName: 'A', email: 'carol@corp.com' };
      const out = await updateProfile(ctxWith(tx, channel), input);
      expect(out.ok && out.value.changed).toEqual(['display_name']);
      expect(tx.user.update.mock.calls[0]?.[0].data).toEqual({ displayName: 'A' });
    }
  });

  it('audits the changed field in the same transaction, never the values', async () => {
    const tx = profileTx();
    const out = await updateProfile(ctxWith(tx), { displayName: 'Brand New Name' });
    expect(out.ok && out.value.changed).toEqual(['display_name']);
    expect(tx.auditLog.create).toHaveBeenCalledTimes(1);
    const data = tx.auditLog.create.mock.calls[0]?.[0].data;
    expect(data).toMatchObject({
      action: 'PROFILE_UPDATED',
      actorUserId: ME,
      justification: 'Changed fields: display_name',
      targetUserId: ME,
    });
    const text = JSON.stringify(data);
    for (const v of ['Brand New Name', 'Old']) {
      expect(text).not.toContain(v);
    }
    expect(data.context).toBeUndefined();
  });

  it('gives the MCP channel its audit context row', async () => {
    const tx = profileTx();
    await updateProfile(ctxWith(tx, mcp), { displayName: 'New' });
    expect(tx.auditLog.create.mock.calls[0]?.[0].data.context.create.channel).toBe('MCP');
  });

  it('writes nothing on a no-op save', async () => {
    const tx = profileTx({ current: { displayName: 'Same' } });
    const out = await updateProfile(ctxWith(tx), { displayName: ' Same ' });
    expect(out.ok && out.value).toEqual({ changed: [], displayName: 'Same' });
    expect(tx.user.update).not.toHaveBeenCalled();
    expect(tx.auditLog.create).not.toHaveBeenCalled();
  });

  it('counts the last 24 h of MCP-channel rows only, after the actor lock', async () => {
    const tx = profileTx({ count: 4 });
    const ctx = ctxWith(tx, mcp);
    lockSql.length = 0;
    const out = await updateProfile(ctx, { displayName: 'Fifth' });
    expect(out.ok).toBe(true);
    const where = tx.auditLog.count.mock.calls[0]?.[0].where;
    expect(where).toMatchObject({
      action: 'PROFILE_UPDATED',
      actorUserId: ME,
      context: { is: { channel: 'MCP' } },
      ts: { gte: new Date(NOW.getTime() - 86_400_000) },
    });
    expect(lockSql[0]).toContain('FOR NO KEY UPDATE');
  });

  it('refuses the sixth MCP display-name change within 24 h and writes nothing', async () => {
    const tx = profileTx({ count: 5 });
    const out = await updateProfile(ctxWith(tx, mcp), { displayName: 'Sixth' });
    expect(out).toMatchObject({ code: 'rate_limited', ok: false });
    expect(tx.user.update).not.toHaveBeenCalled();
    expect(tx.auditLog.create).not.toHaveBeenCalled();
  });

  it("does not rate-limit a web edit (the budget is the agent channel's)", async () => {
    const tx = profileTx({ count: 99 });
    const out = await updateProfile(ctxWith(tx), { displayName: 'Web edit' });
    expect(out.ok).toBe(true);
    expect(tx.auditLog.count).not.toHaveBeenCalled();
  });
});

describe('shareSession / revokeShare', () => {
  const sid = '00000000-0000-4000-8000-0000000000aa';
  it('refuses a session the actor does not own', async () => {
    const tx = { session: { findFirst: vi.fn().mockResolvedValue(null) } };
    const out = await shareSession(ctxWith(tx), { email: 'a@b.co', sessionId: sid });
    expect(!out.ok && out.message).toBe('Session not found.');
  });

  it('creates grant and audit row; refuses self and duplicates', async () => {
    const tx = {
      accessGrant: {
        create: vi.fn().mockResolvedValue({ id: 'g1' }),
        findFirst: vi.fn().mockResolvedValue(null),
      },
      auditLog: { create: vi.fn() },
      session: { findFirst: vi.fn().mockResolvedValue({ sessionId: sid }) },
      user: {
        findMany: vi
          .fn()
          .mockResolvedValue([{ deactivatedAt: null, githubLogin: 'carol', id: 'other' }]),
      },
    };
    const out = await shareSession(ctxWith(tx), { days: 30, email: 'A@B.co', sessionId: sid });
    expect(out.ok && out.value).toMatchObject({ email: 'a@b.co', recipientLogin: 'carol' });
    expect(tx.accessGrant.create.mock.calls[0]?.[0].data.expiresAt).toEqual(
      new Date(NOW.getTime() + 30 * 86_400_000),
    );
    expect(tx.auditLog.create.mock.calls[0]?.[0].data.action).toBe('GRANT_APPROVED');

    tx.accessGrant.findFirst.mockResolvedValue({ id: 'x' });
    const dup = await shareSession(ctxWith(tx), { email: 'a@b.co', sessionId: sid });
    expect(!dup.ok && dup.message).toBe('Already shared with a@b.co.');
    // Only the owner's own shares count as duplicates, not an investigation grant.
    expect(tx.accessGrant.findFirst.mock.calls.at(-1)?.[0].where.grantedByUserId).toBe(ME);

    // Addresses that differ in case alone cannot be told apart, so nobody gets the transcript.
    const row = { deactivatedAt: null, githubLogin: null };
    tx.user.findMany.mockResolvedValue([
      { ...row, id: 'x' },
      { ...row, id: 'y' },
    ]);
    const two = await shareSession(ctxWith(tx), { email: 'a@b.co', sessionId: sid });
    expect(two).toMatchObject({ code: 'conflict', ok: false });

    tx.user.findMany.mockResolvedValue([{ ...row, deactivatedAt: NOW, id: 'x' }]);
    const off = await shareSession(ctxWith(tx), { email: 'a@b.co', sessionId: sid });
    expect(off).toMatchObject({ code: 'not_found', ok: false });
    expect(tx.accessGrant.create).toHaveBeenCalledTimes(1);

    tx.user.findMany.mockResolvedValue([{ ...row, id: ME }]);
    const self = await shareSession(ctxWith(tx), { email: 'a@b.co', sessionId: sid });
    expect(!self.ok && self.message).toBe('You cannot share a session with yourself.');
  });

  const lookupTx = (recent = 0) => ({
    accessGrant: { create: vi.fn(), findFirst: vi.fn().mockResolvedValue(null) },
    auditLog: { count: vi.fn().mockResolvedValue(recent), create: vi.fn() },
    session: { findFirst: vi.fn().mockResolvedValue({ sessionId: sid }) },
    user: {
      findMany: vi
        .fn()
        .mockResolvedValue([
          { deactivatedAt: null, displayName: 'Carol', githubLogin: 'mallory', id: 'm' },
        ]),
    },
  });

  it('a lookup names the recipient, gives no access and leaves an audit row', async () => {
    const tx = lookupTx();
    const out = await lookupShareRecipient(ctxWith(tx), { email: ' A@b.co', sessionId: sid });
    expect(out).toEqual({
      ok: true,
      value: { displayName: 'Carol', githubLogin: 'mallory', recipientId: 'm' },
    });
    expect(tx.accessGrant.create).not.toHaveBeenCalled();
    expect(tx.auditLog.create.mock.calls[0]?.[0].data).toMatchObject({
      action: 'GRANT_REQUESTED',
      // The id, not the address: erasing the recipient must leave no email in this row.
      justification: expect.stringMatching(/user:m\./),
      targetSessionId: sid,
      targetUserId: ME,
    });
  });

  it('a lookup needs an own session and stops at 30 a day', async () => {
    const capped = lookupTx(30);
    const out = await lookupShareRecipient(ctxWith(capped), { email: 'a@b.co', sessionId: sid });
    expect(out).toMatchObject({ code: 'rate_limited', ok: false });
    expect(capped.user.findMany).not.toHaveBeenCalled();
    const foreign = lookupTx();
    foreign.session.findFirst.mockResolvedValue(null);
    await lookupShareRecipient(ctxWith(foreign), { email: 'a@b.co', sessionId: sid });
    expect(foreign.user.findMany).not.toHaveBeenCalled();
  });

  it('refuses when the address moved to another account after the owner confirmed it', async () => {
    const tx = lookupTx();
    const out = await shareSession(ctxWith(tx), {
      email: 'a@b.co',
      recipientId: 'carol',
      sessionId: sid,
    });
    expect(out).toMatchObject({ code: 'conflict', ok: false });
    expect(tx.accessGrant.create).not.toHaveBeenCalled();
  });

  it('revoke distinguishes gone, already revoked and race', async () => {
    const tx = {
      accessGrant: { findFirst: vi.fn(), updateMany: vi.fn() },
      auditLog: { create: vi.fn() },
      session: { findFirst: vi.fn().mockResolvedValue({ sessionId: sid }) },
    };
    tx.accessGrant.findFirst.mockResolvedValue(null);
    const gone = await revokeShare(ctxWith(tx), { grantId: 'g', sessionId: sid });
    expect(!gone.ok && gone.message).toMatch(/no longer exists/);
    tx.accessGrant.findFirst.mockResolvedValue({
      grantedByUserId: ME,
      granteeUserId: 'u',
      revokedAt: NOW,
    });
    const already = await revokeShare(ctxWith(tx), { grantId: 'g', sessionId: sid });
    expect(!already.ok && already.message).toMatch(/already revoked/);
    tx.accessGrant.findFirst.mockResolvedValue({
      grantedByUserId: ME,
      granteeUserId: 'u',
      revokedAt: null,
    });
    tx.accessGrant.updateMany.mockResolvedValue({ count: 0 });
    const race = await revokeShare(ctxWith(tx), { grantId: 'g', sessionId: sid });
    expect(!race.ok && race.code).toBe('conflict');
    expect(tx.auditLog.create).not.toHaveBeenCalled();
    tx.accessGrant.updateMany.mockResolvedValue({ count: 1 });
    const ok = await revokeShare(ctxWith(tx), { grantId: 'g', sessionId: sid });
    expect(ok.ok).toBe(true);
    expect(tx.auditLog.create.mock.calls[0]?.[0].data.action).toBe('GRANT_REVOKED');
  });
});

describe('revokeShare on an investigation grant', () => {
  // Owner decision: the person investigated sees the grant but cannot end it.
  it.each(['admin-9', null])('refuses the session owner when granted by %s', async (grantedBy) => {
    const tx = {
      accessGrant: {
        findFirst: vi.fn().mockResolvedValue({
          grantedByUserId: grantedBy,
          granteeUserId: 'u',
          revokedAt: null,
        }),
        updateMany: vi.fn(),
      },
      auditLog: { create: vi.fn() },
      session: { findFirst: vi.fn().mockResolvedValue({ sessionId: 's' }) },
    };
    const out = await revokeShare(ctxWith(tx), { grantId: 'g', sessionId: 's' });
    expect(out).toMatchObject({ code: 'policy_denied', ok: false });
    expect(tx.accessGrant.updateMany).not.toHaveBeenCalled();
    expect(tx.auditLog.create).not.toHaveBeenCalled();
  });
});

describe('unlinkSessionPR', () => {
  it('only removes MANUAL links', async () => {
    const tx = {
      session: { findFirst: vi.fn().mockResolvedValue({ repoId: 'r' }) },
      sessionPRLink: { deleteMany: vi.fn().mockResolvedValue({ count: 0 }) },
    };
    const out = await unlinkSessionPR(ctxWith(tx), { prNumber: 3, sessionId: 's' });
    expect(!out.ok && out.message).toBe('Only manually-added links can be removed.');
    const bad = await unlinkSessionPR(ctxWith(tx), { prNumber: 0, sessionId: 's' });
    expect(!bad.ok && bad.message).toBe('A valid PR number is required.');
  });
});

describe('revokeHookToken', () => {
  it('404/409/ok with audit in-tx', async () => {
    const tx = {
      auditLog: { create: vi.fn() },
      authToken: { findFirst: vi.fn(), updateMany: vi.fn().mockResolvedValue({ count: 1 }) },
    };
    tx.authToken.findFirst.mockResolvedValue(null);
    expect((await revokeHookToken(ctxWith(tx), { tokenId: 't' })).ok).toBe(false);
    tx.authToken.findFirst.mockResolvedValue({ revokedAt: NOW });
    const dup = await revokeHookToken(ctxWith(tx), { tokenId: 't' });
    expect(!dup.ok && dup.code).toBe('conflict');
    tx.authToken.findFirst.mockResolvedValue({ revokedAt: null });
    expect((await revokeHookToken(ctxWith(tx), { tokenId: 't' })).ok).toBe(true);
    expect(tx.auditLog.create.mock.calls[0]?.[0].data.action).toBe('HOOK_TOKEN_REVOKED');
    expect(tx.authToken.updateMany.mock.calls[0]?.[0].where.userId).toBe(ME);
  });
});

describe('F7: every me write re-checks the actor live, under FOR NO KEY UPDATE', () => {
  const gone = { deactivatedAt: new Date(), orgRole: 'MEMBER' };

  it('refuses a deactivated actor in each domain function and writes nothing', async () => {
    const tx = {
      auditLog: { create: vi.fn() },
      authToken: { findFirst: vi.fn(), updateMany: vi.fn() },
      session: { findFirst: vi.fn() },
      sessionPRLink: { deleteMany: vi.fn() },
      user: { findFirst: vi.fn(), update: vi.fn() },
      visibilityPolicy: { findUnique: vi.fn(), upsert: vi.fn() },
    } as unknown as Tx;
    const c = ctxWith(tx, { kind: 'web' }, gone);
    const results = [
      await shareSession(c, { days: 7, email: 'a@b.co', sessionId: 's1' }),
      await revokeShare(c, { grantId: 'g', sessionId: 's1' }),
      await unlinkSessionPR(c, { prNumber: 1, sessionId: 's1' }),
      await revokeHookToken(c, { tokenId: 't' }),
      await updatePrivacySettings(c, { allowJudgeAnalysis: true }),
      await updateProfile(c, { displayName: 'x' }),
    ];
    for (const r of results) {
      expect(r).toMatchObject({ code: 'forbidden', ok: false });
    }
    expect(tx.auditLog?.create).not.toHaveBeenCalled();
    expect(tx.session?.findFirst).not.toHaveBeenCalled();
    expect(tx.visibilityPolicy?.upsert).not.toHaveBeenCalled();
    expect(tx.user?.update).not.toHaveBeenCalled();
    expect(lockSql.length).toBeGreaterThanOrEqual(6);
    expect(lockSql.every((q) => q.includes('FOR NO KEY UPDATE'))).toBe(true);
  });
});
