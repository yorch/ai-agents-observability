import { beforeEach, describe, expect, it, vi } from 'vitest';
import { configureQueries } from './db';

const mockPrisma = {
  auditLog: { findMany: vi.fn() },
  oAuthClient: { findMany: vi.fn(async () => []) },
};

vi.mock('@ai-agents-observability/db', () => ({
  createClient: vi.fn(() => mockPrisma),
  Prisma: { empty: { strings: [''], values: [] }, sql: () => ({}) },
  withInteractiveOnly: <T>(c: T): T => c,
}));

beforeEach(() => {
  configureQueries({ databaseUrl: 'postgresql://test:test@x:5432/x' });
  mockPrisma.auditLog.findMany.mockReset();
});

describe('listOwnAuditLog', () => {
  it('does not filter out system-written rows and reports a null actor for them', async () => {
    mockPrisma.auditLog.findMany.mockResolvedValue([
      {
        action: 'VIEW_SESSION',
        actor: null,
        actorUserId: null,
        context: null,
        id: 7n,
        justification: null,
        targetSessionId: null,
        ts: new Date('2026-01-01T00:00:00Z'),
      },
    ]);
    const { listOwnAuditLog } = await import('./me-read-queries');
    const out = await listOwnAuditLog('user-1', 0, 10);
    const args = mockPrisma.auditLog.findMany.mock.calls[0]?.[0] as { where: object };
    expect(args.where).toEqual({ targetUserId: 'user-1' });
    expect(out.rows).toHaveLength(1);
    expect(out.rows[0]).toMatchObject({ actorDisplayName: null, actorUserId: null, id: '7' });
  });
});
