import { describe, expect, it } from 'vitest';

import { PROJECTION_CLAIM_TYPES, PROJECTION_CLAIMS } from '../src/projection-queries';

describe('claim registry', () => {
  it('declares a complete definition for every claim', () => {
    expect(PROJECTION_CLAIM_TYPES.length).toBeGreaterThan(0);
    for (const type of PROJECTION_CLAIM_TYPES) {
      const claim = PROJECTION_CLAIMS[type];
      expect(claim.description.length).toBeGreaterThan(0);
      expect(['above', 'below']).toContain(claim.betterWhen);
      expect(['level', 'reduction']).toContain(claim.realizedQuantity);
      // Every claim must gate on volume, or "not yet measurable" is unreachable
      // and some segment will eventually render a delta from three rows.
      expect(claim.minPostPeriodVolume).toBeGreaterThan(0);
      expect(claim.volumeNoun.length).toBeGreaterThan(0);
    }
  });
});
