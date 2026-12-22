import { describe, expect, it } from 'vitest';

import { isUuid } from './uuid';

describe('isUuid', () => {
  it('accepts any version in either case, and nothing else', () => {
    expect(isUuid('0192f3a0-7c1e-7b7a-9d5e-0123456789ab')).toBe(true);
    expect(isUuid('0192F3A0-7C1E-4B7A-9D5E-0123456789AB')).toBe(true);
    for (const v of [
      undefined,
      null,
      7,
      '',
      'not-a-uuid',
      ' 0192f3a0-7c1e-7b7a-9d5e-0123456789ab',
    ]) {
      expect(isUuid(v)).toBe(false);
    }
  });
});
