import { describe, expect, it } from 'vitest';

import { revertedPrNumber } from './pull-request';

describe('revertedPrNumber', () => {
  const REPO = 'acme/widget';

  it("reads the body GitHub's Revert button writes", () => {
    // Format seen on live reverts, e.g. "Reverts vercel/next.js#102024".
    expect(revertedPrNumber('Revert "Add x"', 'Reverts acme/widget#123', REPO)).toBe(123);
    expect(revertedPrNumber('Revert "Add x"', 'Reverts Acme/Widget#123. Re-land.', REPO)).toBe(123);
  });

  it('reads the short form and curly quotes', () => {
    expect(revertedPrNumber('Revert “Add x”', 'Why.\n\nReverts #7', REPO)).toBe(7);
  });

  it('ignores another repository, other titles and a missing number', () => {
    expect(revertedPrNumber('Revert "Add x"', 'Reverts other/widget#123', REPO)).toBeNull();
    expect(revertedPrNumber('Fix x', 'Reverts acme/widget#123', REPO)).toBeNull();
    expect(revertedPrNumber('Revert "Add x"', null, REPO)).toBeNull();
  });
});
