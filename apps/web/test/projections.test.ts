import { beforeEach, describe, expect, it, vi } from 'vitest';

import {
  MIN_RANGE_FRACTION,
  rangeFrom,
  recordProjections,
  startOfUtcDay,
} from '../src/lib/projections';

beforeEach(() => {
  process.env.DATABASE_URL = 'postgresql://test:test@x:5432/x';
});

const mockPrisma = {
  projection: { createMany: vi.fn(), findMany: vi.fn() },
};

vi.mock('@ai-agents-observability/db', () => ({
  createClient: vi.fn(() => mockPrisma),
  Prisma: {
    empty: { strings: [''], values: [] },
    join: (values: unknown[]) => ({ strings: [], values }),
    sql: (strings: TemplateStringsArray, ...values: unknown[]) => ({ strings, values }),
  },
  withInteractiveOnly: <T>(c: T): T => c,
}));

describe('rangeFrom', () => {
  it('uses the spread between independent estimators', () => {
    const r = rangeFrom([100, 160]);
    expect(r.low).toBe(100);
    expect(r.high).toBe(160);
  });

  it('never produces a point estimate, even from one estimator', () => {
    // The whole discipline is ranges; a single estimator has no spread to
    // report, and writing it into both ends would be a point estimate wearing a
    // range's clothing.
    const r = rangeFrom([100]);
    expect(r.high).toBeGreaterThan(r.low);
    expect(r.high - r.low).toBeCloseTo(100 * MIN_RANGE_FRACTION, 6);
  });

  it('widens estimators that happen to agree', () => {
    const r = rangeFrom([100, 101]);
    expect(r.high - r.low).toBeGreaterThan(1);
  });

  it('never claims a negative floor', () => {
    expect(rangeFrom([0]).low).toBe(0);
    expect(rangeFrom([1]).low).toBeGreaterThanOrEqual(0);
  });

  it('is empty-safe', () => {
    expect(rangeFrom([])).toEqual({ high: 0, low: 0 });
    expect(rangeFrom([Number.NaN])).toEqual({ high: 0, low: 0 });
  });
});

describe('recordProjections (web binding)', () => {
  it('registers through the guarded client and writes nothing for an empty batch', async () => {
    mockPrisma.projection.findMany.mockReset();
    mockPrisma.projection.createMany.mockReset();
    await expect(recordProjections([])).resolves.toEqual([]);
    expect(mockPrisma.projection.createMany).not.toHaveBeenCalled();
  });
});

describe('startOfUtcDay', () => {
  it('truncates so a rolling claim keys to one row per day, not per page view', () => {
    const a = startOfUtcDay(new Date('2026-08-13T09:15:00Z'));
    const b = startOfUtcDay(new Date('2026-08-13T23:59:59Z'));
    expect(a.toISOString()).toBe('2026-08-13T00:00:00.000Z');
    expect(a.getTime()).toBe(b.getTime());
  });
});
