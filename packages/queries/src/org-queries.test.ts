import type { PrismaClient } from '@ai-agents-observability/db';
import { describe, expect, it, vi } from 'vitest';

import { setQueriesDbForTesting } from './db';
import { arrayMedian, searchSessions } from './org-queries';

describe('arrayMedian', () => {
  it('averages the two middle values of an even count', () => {
    expect(arrayMedian([1, 3])).toBe(2);
    expect(arrayMedian([1, 2, 4, 100])).toBe(3);
  });

  it('takes the middle value of an odd count, and null of none', () => {
    expect(arrayMedian([1, 5, 9])).toBe(5);
    expect(arrayMedian([])).toBeNull();
  });
});

describe('searchSessions with a tool filter', () => {
  type Args = { skip: number; take: number; where: { sessionId: { in: string[] } } };

  it('counts and pages past any number of matching sessions', async () => {
    // Newest first, as the id query returns them. More than one statement can bind.
    const ids = Array.from({ length: 25_020 }, (_, i) => `s${i}`);
    const findMany = vi.fn(async ({ skip, take, where }: Args) =>
      where.sessionId.in.slice(skip, skip + take).map((sessionId) => ({
        repo: null,
        sessionId,
        totalCostUsd: 0,
        user: { displayName: null, githubLogin: null },
      })),
    );
    setQueriesDbForTesting({
      $queryRaw: async () => ids.map((session_id) => ({ session_id })),
      session: { count: async ({ where }: Args) => where.sessionId.in.length, findMany },
      user: { findMany: async () => [{ id: 'u1' }] },
    } as unknown as PrismaClient);

    // Page 201 is ids 10_000 to 10_049: the first of the second statement.
    const page = await searchSessions({ page: 201, toolName: 'Bash' }, true);
    expect(page.total).toBe(25_020);
    expect(page.results.map((r) => r.sessionId)).toEqual(ids.slice(10_000, 10_050));

    const last = await searchSessions({ page: 501, toolName: 'Bash' }, true);
    expect(last.results.map((r) => r.sessionId)).toEqual(ids.slice(25_000));
    for (const [args] of findMany.mock.calls) {
      expect(args.where.sessionId.in.length).toBeLessThan(32_767);
    }
  });
});
