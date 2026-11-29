import type { DbClient } from '@ai-agents-observability/oauth';
import { beforeEach, describe, expect, it } from 'vitest';

import { resetLastUsedThrottle, touchLastUsed } from '../../src/auth/verify';

// A first-use write that fails must NOT be recorded as done: the retry has to write it
// (the refresh-race rule depends on last_used_at being durable, REVIEW-oauth MINOR-9).
describe('touchLastUsed ordering', () => {
  beforeEach(() => resetLastUsedThrottle());

  it('does not mark the jti touched when the first write fails', async () => {
    let calls = 0;
    const db = {
      oAuthToken: {
        findUnique: async () => null,
        updateMany: async () => {
          calls++;
          if (calls === 1) {
            throw new Error('db down');
          }
          return { count: 1 };
        },
      },
    } as unknown as DbClient;
    const now = new Date('2026-01-01T00:00:00Z');
    await expect(touchLastUsed(db, 'jti-1', now)).rejects.toThrow('db down');
    await expect(touchLastUsed(db, 'jti-1', now)).resolves.toBeUndefined();
    expect(calls).toBe(2);
    // Now recorded: the next call inside a minute does not write.
    await touchLastUsed(db, 'jti-1', now);
    expect(calls).toBe(2);
  });
});
