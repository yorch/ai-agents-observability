import type { PrismaClient } from '@ai-agents-observability/db';
import { describe, expect, it, vi } from 'vitest';

import type { ActionCtx } from '../src/ctx';
import { webActionPolicy } from '../src/ctx';
import { submitSessionFeedback } from '../src/feedback';

const scores = vi.hoisted(() => ({ deleteScore: vi.fn(), upsertScore: vi.fn() }));
vi.mock('@ai-agents-observability/queries/scores', () => scores);

function setup(owned: boolean) {
  const tx = {
    $queryRaw: vi.fn().mockResolvedValue([{ deactivatedAt: null, orgRole: 'MEMBER' }]),
    session: { findFirst: vi.fn().mockResolvedValue(owned ? { sessionId: 's' } : null) },
    sessionFeedback: { deleteMany: vi.fn(), upsert: vi.fn() },
  };
  const db = {
    $transaction: async (fn: (t: unknown) => unknown) => fn(tx),
  } as unknown as PrismaClient;
  const ctx: ActionCtx = {
    actor: { channel: { kind: 'web' }, userId: 'u' },
    allRunsDb: () => db,
    db,
    meta: { ip: null, userAgent: null },
    now: () => new Date(),
    policy: webActionPolicy(),
  };
  return { ctx, tx };
}

describe('submitSessionFeedback', () => {
  it('refuses a deactivated actor under the live lock (F7)', async () => {
    const { ctx, tx } = setup(true);
    tx.$queryRaw.mockResolvedValue([{ deactivatedAt: new Date(), orgRole: 'MEMBER' }]);
    const out = await submitSessionFeedback(ctx, { sentiment: 'up', sessionId: 's' });
    expect(out).toMatchObject({ code: 'forbidden', ok: false });
    expect(tx.sessionFeedback.upsert).not.toHaveBeenCalled();
  });

  it('refuses a session the actor does not own, writing nothing', async () => {
    scores.deleteScore.mockClear();
    const { ctx, tx } = setup(false);
    const out = await submitSessionFeedback(ctx, { sentiment: 'up', sessionId: 's' });
    expect(!out.ok && out.message).toBe('Session not found.');
    expect(tx.sessionFeedback.upsert).not.toHaveBeenCalled();
  });

  it('clears everything when all inputs are empty', async () => {
    scores.deleteScore.mockClear();
    const { ctx, tx } = setup(true);
    const out = await submitSessionFeedback(ctx, {
      note: '  ',
      sentiment: 'sideways',
      sessionId: 's',
    });
    expect(out.ok && out.value.cleared).toBe(true);
    expect(tx.sessionFeedback.deleteMany).toHaveBeenCalled();
    expect(scores.deleteScore).toHaveBeenCalledTimes(2);
  });

  it('upserts the row, truncating the note, and deletes unanswered scores', async () => {
    scores.deleteScore.mockClear();
    const { ctx, tx } = setup(true);
    const out = await submitSessionFeedback(ctx, {
      note: 'n'.repeat(1500),
      sentiment: 'down',
      sessionId: 's',
    });
    expect(out.ok && out.value.cleared).toBe(false);
    const arg = tx.sessionFeedback.upsert.mock.calls[0]?.[0];
    expect(arg.create.note).toHaveLength(1000);
    expect(arg.create.sentiment).toBe('down');
    expect(scores.deleteScore).toHaveBeenCalledTimes(2);
  });
});
