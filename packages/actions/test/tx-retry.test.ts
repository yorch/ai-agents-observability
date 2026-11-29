import { describe, expect, it } from 'vitest';

import { JOINED_TX, withTxRetry } from '../src/roles';

// REVIEW-final N6: inside a JOINED transaction a 40P01 leaves the transaction aborted, so
// a domain-level retry would only fail with 25P02 and mask the real error. Only the owner
// of the outer transaction may retry.
describe('withTxRetry', () => {
  const deadlock = () => Object.assign(new Error('deadlock detected'), { code: 'P2034' });

  it('retries once on a retryable error for an ordinary client', async () => {
    let calls = 0;
    const out = await withTxRetry(async () => {
      calls++;
      if (calls === 1) {
        throw deadlock();
      }
      return 'ok';
    }, {});
    expect(out).toBe('ok');
    expect(calls).toBe(2);
  });

  it('does not retry on a joined transaction handle', async () => {
    let calls = 0;
    const joined = { [JOINED_TX]: true };
    await expect(
      withTxRetry(async () => {
        calls++;
        throw deadlock();
      }, joined),
    ).rejects.toThrow(/deadlock/);
    expect(calls).toBe(1);
  });
});
