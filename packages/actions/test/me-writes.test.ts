import type { PrismaClient } from '@ai-agents-observability/db';
import { describe, expect, it, vi } from 'vitest';

import { revokeHookToken } from '../src/cli-token';
import type { ActionCtx } from '../src/ctx';
import { webActionPolicy } from '../src/ctx';
import { unlinkSessionPR } from '../src/pr-link';
import { updatePrivacySettings } from '../src/privacy';
import { updateProfile } from '../src/profile';
import { revokeShare, shareSession } from '../src/share';

vi.mock('@ai-agents-observability/db', () => ({
  AuditAction: {
    GRANT_APPROVED: 'GRANT_APPROVED',
    GRANT_REVOKED: 'GRANT_REVOKED',
    HOOK_TOKEN_REVOKED: 'HOOK_TOKEN_REVOKED',
    PRIVACY_POLICY_CHANGED: 'PRIVACY_POLICY_CHANGED',
  },
  computePRRollup: vi.fn(),
  GrantScope: { SINGLE_SESSION: 'SINGLE_SESSION' },
  isUniqueViolation: (e: unknown) => (e as { code?: string })?.code === 'P2002',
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
  it('rejects a long display name and bad email', async () => {
    const tx = { user: { update: vi.fn() } };
    const a = await updateProfile(ctxWith(tx), { displayName: 'x'.repeat(121) });
    expect(!a.ok && a.message).toBe('Display name must be 120 characters or fewer.');
    const b = await updateProfile(ctxWith(tx), { displayName: 'a', email: 'nope' });
    expect(!b.ok && b.message).toBe('Enter a valid email address.');
    expect(tx.user.update).not.toHaveBeenCalled();
  });

  it('refuses email on mcp but accepts display name alone', async () => {
    const tx = {
      user: { update: vi.fn().mockResolvedValue({ displayName: 'A', email: 'a@b.co' }) },
    };
    const refused = await updateProfile(ctxWith(tx, mcp), { displayName: 'A', email: 'a@b.co' });
    expect(!refused.ok && refused.code).toBe('policy_denied');
    const ok = await updateProfile(ctxWith(tx, mcp), { displayName: 'A' });
    expect(ok.ok).toBe(true);
    expect(tx.user.update.mock.calls[0]?.[0].data).toEqual({ displayName: 'A' });
  });

  it('maps a unique violation to the existing message', async () => {
    const tx = { user: { update: vi.fn().mockRejectedValue({ code: 'P2002' }) } };
    const out = await updateProfile(ctxWith(tx), { displayName: 'A', email: 'a@b.co' });
    expect(!out.ok && out.message).toBe('That email is already used by another account.');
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
      user: { findFirst: vi.fn().mockResolvedValue({ id: 'other' }) },
    };
    const out = await shareSession(ctxWith(tx), { days: 30, email: 'A@B.co', sessionId: sid });
    expect(out.ok && out.value.email).toBe('a@b.co');
    expect(tx.accessGrant.create.mock.calls[0]?.[0].data.expiresAt).toEqual(
      new Date(NOW.getTime() + 30 * 86_400_000),
    );
    expect(tx.auditLog.create.mock.calls[0]?.[0].data.action).toBe('GRANT_APPROVED');

    tx.accessGrant.findFirst.mockResolvedValue({ id: 'x' });
    const dup = await shareSession(ctxWith(tx), { email: 'a@b.co', sessionId: sid });
    expect(!dup.ok && dup.message).toBe('Already shared with a@b.co.');

    tx.user.findFirst.mockResolvedValue({ id: ME });
    const self = await shareSession(ctxWith(tx), { email: 'a@b.co', sessionId: sid });
    expect(!self.ok && self.message).toBe('You cannot share a session with yourself.');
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
    tx.accessGrant.findFirst.mockResolvedValue({ granteeUserId: 'u', revokedAt: NOW });
    const already = await revokeShare(ctxWith(tx), { grantId: 'g', sessionId: sid });
    expect(!already.ok && already.message).toMatch(/already revoked/);
    tx.accessGrant.findFirst.mockResolvedValue({ granteeUserId: 'u', revokedAt: null });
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
