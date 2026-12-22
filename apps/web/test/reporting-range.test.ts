import { describe, expect, it } from 'vitest';

import { parseReportRange } from '../src/lib/reporting-range';

const now = new Date('2026-08-28T12:00:00.000Z');

describe('parseReportRange', () => {
  it('includes the whole of the last day', () => {
    const r = parseReportRange({ from: '2026-08-01', to: '2026-08-20' }, now);
    expect(r.start.toISOString()).toBe('2026-08-01T00:00:00.000Z');
    expect(r.end.toISOString()).toBe('2026-08-20T23:59:59.999Z');
  });

  it('falls back to now for a date it cannot read', () => {
    expect(parseReportRange({ range: '7', to: 'nonsense' }, now).end).toEqual(now);
  });
});
