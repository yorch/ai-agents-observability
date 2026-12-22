import { describe, expect, it } from 'vitest';

import { parseDayBound } from './date-bound';

describe('parseDayBound', () => {
  it('reads a date with no time as the whole UTC day', () => {
    expect(parseDayBound('2026-08-20', 'start')?.toISOString()).toBe('2026-08-20T00:00:00.000Z');
    expect(parseDayBound('2026-08-20', 'end')?.toISOString()).toBe('2026-08-20T23:59:59.999Z');
  });

  it('takes a value with a time as given, at either end', () => {
    const at = '2026-08-20T09:30:00.000Z';
    expect(parseDayBound(at, 'start')?.toISOString()).toBe(at);
    expect(parseDayBound(at, 'end')?.toISOString()).toBe(at);
  });

  it('is undefined when empty or not a date', () => {
    for (const raw of [undefined, null, '', 'yesterday', '2026-13-45']) {
      expect(parseDayBound(raw, 'end')).toBeUndefined();
    }
  });
});
