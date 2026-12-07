import { describe, expect, it, vi } from 'vitest';

import { countDistinctToolCalls } from './audit-queries';

const args = {
  action: 'VIEW_TRANSCRIPT',
  actorUserId: '00000000-0000-4000-8000-0000000000a1',
  since: new Date('2026-01-01T00:00:00Z'),
  toolName: 'org_search_transcripts',
};

describe('countDistinctToolCalls', () => {
  it('returns the count and binds actor, window, action and tool', async () => {
    const $queryRaw = vi.fn(async () => [{ calls: 7n }]);
    expect(await countDistinctToolCalls({ $queryRaw } as never, args)).toBe(7);
    const [strings, ...values] = $queryRaw.mock.calls[0] as unknown as [
      TemplateStringsArray,
      ...unknown[],
    ];
    expect(values).toEqual([args.actorUserId, args.since, args.action, args.toolName]);
    const sql = strings.join('?');
    expect(sql).toContain('COUNT(DISTINCT c.request_id)');
    expect(sql).toContain('a.actor_user_id');
  });

  it.each([[[]], [[{ calls: null }]], [[{ calls: 'x' }]]])('fails closed on %j', async (rows) => {
    const $queryRaw = vi.fn(async () => rows);
    await expect(countDistinctToolCalls({ $queryRaw } as never, args)).rejects.toThrow();
  });

  it('propagates a read error', async () => {
    const $queryRaw = vi.fn(async () => {
      throw new Error('db down');
    });
    await expect(countDistinctToolCalls({ $queryRaw } as never, args)).rejects.toThrow('db down');
  });
});
