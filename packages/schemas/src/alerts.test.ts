import { describe, expect, it } from 'vitest';

import {
  BUDGET_THRESHOLD_WINDOW_DAYS,
  detectSpendSpike,
  ERROR_RATE_CRITICAL,
  ERROR_RATE_MIN_CALLS,
  ERROR_RATE_WARN,
  parseBudgetThresholdParams,
  UNKNOWN_MODEL_SURGE_DEFAULT,
} from './alerts';

describe('shared alert thresholds', () => {
  it('keeps warn thresholds below critical thresholds', () => {
    expect(ERROR_RATE_WARN).toBeLessThan(ERROR_RATE_CRITICAL);
    expect(ERROR_RATE_MIN_CALLS).toBeGreaterThan(0);
    expect(UNKNOWN_MODEL_SURGE_DEFAULT).toBeGreaterThan(0);
  });
});

describe('parseBudgetThresholdParams', () => {
  it('parses a fully configured rule', () => {
    expect(parseBudgetThresholdParams({ budgetUsd: 5000, windowDays: 7 })).toEqual({
      budgetUsd: 5000,
      windowDays: 7,
    });
  });

  it('defaults windowDays when omitted', () => {
    expect(parseBudgetThresholdParams({ budgetUsd: 5000 })).toEqual({
      budgetUsd: 5000,
      windowDays: BUDGET_THRESHOLD_WINDOW_DAYS,
    });
  });

  it('coerces numeric strings (form/JSON input)', () => {
    expect(parseBudgetThresholdParams({ budgetUsd: '5000', windowDays: '14' })).toEqual({
      budgetUsd: 5000,
      windowDays: 14,
    });
  });

  it('falls back to the default window for a malformed windowDays instead of NaN', () => {
    // A present-but-non-numeric windowDays must not produce an Invalid Date window
    // (which would silently disable the rule); it falls back to the default.
    for (const bad of ['abc', {}, [], 0, -3, 2.5]) {
      expect(parseBudgetThresholdParams({ budgetUsd: 5000, windowDays: bad })?.windowDays).toBe(
        BUDGET_THRESHOLD_WINDOW_DAYS,
      );
    }
  });

  it('returns null (rule inert) when the budget is missing or non-positive', () => {
    expect(parseBudgetThresholdParams({})).toBeNull();
    expect(parseBudgetThresholdParams(null)).toBeNull();
    expect(parseBudgetThresholdParams({ windowDays: 30 })).toBeNull();
    expect(parseBudgetThresholdParams({ budgetUsd: 0 })).toBeNull();
    expect(parseBudgetThresholdParams({ budgetUsd: -100 })).toBeNull();
    expect(parseBudgetThresholdParams({ budgetUsd: 'not-a-number' })).toBeNull();
  });
});

describe('detectSpendSpike', () => {
  const NOW = new Date('2026-05-22T09:30:00Z');
  /** `costs` ends with yesterday. */
  const daily = (costs: number[]) =>
    costs.map((cost, i) => ({
      cost,
      day: new Date(Date.UTC(2026, 4, 22) - (costs.length - i) * 86_400_000)
        .toISOString()
        .slice(0, 10),
    }));
  const steady = Array.from({ length: 21 }, (_, i) => 95 + ((i * 7) % 11));

  it('stays silent on steady spend', () => {
    expect(detectSpendSpike(daily(steady), NOW)).toBeNull();
  });

  it('compares the average day, and grades the rise', () => {
    const warn = detectSpendSpike(daily([...steady.slice(0, 14), ...Array(7).fill(108.5)]), NOW);
    expect(warn).toMatchObject({ currentCost: 108.5, severity: 'warn' });
    const critical = detectSpendSpike(daily([...steady.slice(0, 14), ...Array(7).fill(300)]), NOW);
    expect(critical).toMatchObject({ currentCost: 300, severity: 'critical' });
  });

  it('ignores today, which is not over yet', () => {
    const today = { cost: 10_000, day: '2026-05-22' };
    expect(detectSpendSpike([...daily(steady), today], NOW)).toBeNull();
  });

  it('counts a day without rows as no spend', () => {
    const alternating = daily([
      ...Array.from({ length: 14 }, (_, i) => (i % 2 ? 0 : 100)),
      ...Array(7).fill(100),
    ]);
    const rows = alternating.filter((d) => d.cost > 0);
    expect(detectSpendSpike(rows, NOW)).toEqual(detectSpendSpike(alternating, NOW));
    expect(detectSpendSpike(rows, NOW)).toBeNull();
  });

  it('waits for enough history', () => {
    expect(detectSpendSpike(daily([10, 12, 11, ...Array(7).fill(500)]), NOW)).toBeNull();
    expect(detectSpendSpike([], NOW)).toBeNull();
  });
});
