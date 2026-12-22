import { describe, expect, it } from 'vitest';

import { fmtDurationSec, fmtFriction } from '../src/lib/fmt';

describe('fmtFriction', () => {
  it('renders the 0-1 score at 2dp, never as a percentage', () => {
    expect(fmtFriction(0.4871)).toBe('0.49');
    expect(fmtFriction(0)).toBe('0.00');
    expect(fmtFriction(1)).toBe('1.00');
  });
});

describe('fmtDurationSec', () => {
  it('rounds to whole seconds, and never shows 60 of them', () => {
    expect(fmtDurationSec(173.22800000000001)).toBe('2m 53s');
    expect(fmtDurationSec(59.7)).toBe('1m 0s');
    expect(fmtDurationSec(4.2)).toBe('4s');
  });
});
