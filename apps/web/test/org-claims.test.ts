import { beforeEach, describe, expect, it, vi } from 'vitest';

const queries = vi.hoisted(() => ({
  getOrgModelRoutingBreakdown: vi.fn(),
  getSpendForecast: vi.fn(),
  getTeamSpendForecast: vi.fn(),
}));
const recordProjections = vi.hoisted(() => vi.fn());
const computeRoutingRecommendations = vi.hoisted(() => vi.fn());

vi.mock('../src/lib/org-queries', () => queries);
vi.mock('../src/lib/model-policy', () => ({ getModelPolicies: async () => new Map() }));
vi.mock('../src/lib/routing-queries', () => ({ computeRoutingRecommendations }));
vi.mock('../src/lib/projections', async (original) => ({
  ...(await original<typeof import('../src/lib/projections')>()),
  recordProjections,
}));

import {
  claimIsShown,
  outcomeIsShown,
  type RoutingClaim,
  registerRoutingClaims,
  registerSpendClaims,
  visibleRoutingClaims,
} from '../src/lib/org-claims';

const guardBaseline = { frictionMean: null, revertRate: null, toolErrorRate: null };
const now = new Date('2026-08-11T12:00:00Z');

beforeEach(() => {
  vi.clearAllMocks();
  recordProjections.mockImplementation(async (inputs: unknown[]) => inputs);
});

const routingRow = (agentType: string, developers: number) => ({
  agentType,
  attributedCostUsd: 10,
  callCount: 100,
  developers,
  model: 'm',
  toolCategory: 'fs_read',
});
const rec = (agentType: string) => ({
  agentType,
  cheapCategoryCalls: 100,
  cheapCategorySpend: 10,
  model: 'm',
  monthlySavingHigh: 5,
  monthlySavingLow: 4,
  topCategories: [{ callCount: 100, category: 'fs_read', costUsd: 10 }],
});

describe('forecasts of the org pages', () => {
  it('registers spend from everybody, and says how many people that is', async () => {
    queries.getSpendForecast.mockResolvedValue({
      last7Spend: 70,
      last7Users: 2,
      mtdSpend: 110,
      mtdUsers: 5,
    });
    queries.getTeamSpendForecast.mockResolvedValue([
      { developers: 1, last7Spend: 7, teamName: 'Solo', teamSlug: 'o/solo' },
    ]);
    const claims = await registerSpendClaims({
      budget: null,
      guardBaseline,
      last7Start: now,
      monthStart: now,
      now,
    });

    // `true`: nothing held back. There is no way to pass the reader's own view.
    expect(queries.getSpendForecast.mock.calls[0]?.[2]).toBe(true);
    expect(queries.getTeamSpendForecast.mock.calls[0]?.[1]).toBe(true);
    expect(claims.month).toMatchObject({ baselineValue: 110, metadata: { developers: 2 } });
    const team = claims.teams.get('o/solo');
    expect(team).toMatchObject({ baselineValue: 7, metadata: { developers: 1 } });
    // It is on the record, and still not for a reader of totals.
    expect(claimIsShown(team ?? {}, false)).toBe(false);
    expect(claimIsShown(team ?? {}, true)).toBe(true);
  });

  it('registers routing savings from everybody, and hides one that gives a person away', async () => {
    queries.getOrgModelRoutingBreakdown.mockResolvedValue([routingRow('A', 5), routingRow('B', 1)]);
    computeRoutingRecommendations.mockReturnValue({ recommendations: [rec('A'), rec('B')] });
    const { claims } = await registerRoutingClaims({
      guardBaseline,
      now,
      rangeDays: 30,
      since: now,
    });
    expect(queries.getOrgModelRoutingBreakdown).toHaveBeenCalledExactlyOnceWith(now, true);
    expect(claims).toHaveLength(1);
    expect(claims[0]?.projection).toMatchObject({
      baselineValue: 20,
      metadata: { developers: 1 },
      projectedHigh: 10,
    });

    // The reader's own rows are agent A's only; the claim minus those is one person's.
    const shown = [rec('A')] as unknown as RoutingClaim['recommendations'];
    expect(visibleRoutingClaims(claims, shown, false)).toEqual([]);
    expect(visibleRoutingClaims(claims, shown, true)).toEqual(claims);
  });

  it('shows a closed forecast only when enough people are behind it and its outcome', () => {
    const claim = { metadata: { developers: 4 } };
    expect(outcomeIsShown(claim, { developers: 4 }, false)).toBe(true);
    expect(outcomeIsShown(claim, { developers: 2 }, false)).toBe(false);
    expect(outcomeIsShown(claim, { developers: 0 }, false)).toBe(false);
    expect(outcomeIsShown({ metadata: { developers: 1 } }, { developers: 4 }, false)).toBe(false);
    expect(outcomeIsShown({ metadata: { developers: 1 } }, { developers: 1 }, true)).toBe(true);
    // From before the count was recorded: it may be one person's.
    expect(claimIsShown({}, false)).toBe(false);
    expect(claimIsShown({}, true)).toBe(true);
    expect(outcomeIsShown({}, { developers: 4 }, false)).toBe(false);
  });
});
