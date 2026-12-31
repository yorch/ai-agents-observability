import { describe, expect, it } from 'vitest';

import { drainInFlight, inFlightCount, trackInFlight } from './in-flight';

describe('in-flight webhook work', () => {
  it('waits for tracked work, including a rejection, and forgets it afterwards', async () => {
    let finish: () => void = () => {};
    const slow = new Promise<void>((resolve) => {
      finish = resolve;
    });
    void trackInFlight(slow);
    trackInFlight(Promise.reject(new Error('handler failed'))).catch(() => {});
    expect(inFlightCount()).toBe(2);

    const drained = drainInFlight(1_000);
    finish();
    expect(await drained).toBe(true);
    expect(inFlightCount()).toBe(0);
  });

  it('gives up at the deadline and says so', async () => {
    let finish: () => void = () => {};
    void trackInFlight(
      new Promise<void>((resolve) => {
        finish = resolve;
      }),
    );
    expect(await drainInFlight(20)).toBe(false);
    finish();
    expect(await drainInFlight(1_000)).toBe(true);
  });
});
