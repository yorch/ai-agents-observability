import { describe, expect, it } from 'vitest';

import { dayRangeProblem, parseReportRange } from '../src/lib/reporting-range';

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

  it('counts the days of a custom window, and one day is one day', () => {
    expect(parseReportRange({ from: '2026-08-01', to: '2026-08-09' }, now).label).toBe(
      'Aug 1, 2026 to Aug 9, 2026 (9 days)',
    );
    expect(parseReportRange({ from: '2026-08-05', to: '2026-08-05' }, now).label).toContain(
      '(1 day)',
    );
  });

  it.each([
    [{ from: '2026-08-20', to: '2026-08-01' }, 'after the To date'],
    [{ from: 'garbage' }, 'is not a date'],
    [{ from: '2027-01-01' }, 'in the future'],
  ])('says why %o was not used and shows the default period', (params, reason) => {
    const r = parseReportRange(params, now);
    expect(r.problem).toContain(reason);
    expect(r).toMatchObject({ custom: false, days: 30, label: 'last 30 days' });
  });

  it('takes the first of a repeated param', () => {
    const r = parseReportRange({ from: ['2026-08-01', 'x'], tz: ['UTC', 'UTC'] }, now);
    expect(r).toMatchObject({ from: '2026-08-01', problem: null, timezone: 'UTC' });
  });
});

describe('dayRangeProblem', () => {
  it('accepts an open or equal pair', () => {
    expect(dayRangeProblem('2026-08-01', undefined)).toBeNull();
    expect(dayRangeProblem('2026-08-01', '2026-08-01')).toBeNull();
    expect(dayRangeProblem('', '')).toBeNull();
  });
});
