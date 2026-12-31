import { describe, expect, it } from 'vitest';

import { numberParam } from '../src/jobs/evaluate-alerts';

describe('numberParam', () => {
  it('reads a number, or a numeric string', () => {
    expect(numberParam({ threshold: 5 }, 'threshold', 20)).toBe(5);
    expect(numberParam({ threshold: '0.4' }, 'threshold', 20)).toBe(0.4);
    expect(numberParam({ threshold: 0 }, 'threshold', 20)).toBe(0);
  });

  it.each([
    ['a word', { threshold: 'ten' }],
    ['an empty string', { threshold: '' }],
    ['null', { threshold: null }],
    ['an object', { threshold: {} }],
    ['no params at all', null],
  ])('falls back to the default for %s, instead of NaN', (_name, params) => {
    expect(numberParam(params, 'threshold', 20)).toBe(20);
  });
});
