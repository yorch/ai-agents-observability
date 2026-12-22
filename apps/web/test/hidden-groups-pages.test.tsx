import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { held } from '../src/lib/small-groups';

// The org pages as a viewer of totals gets them, over what the queries return.

const q = vi.hoisted(() => ({
  getActiveBudget: vi.fn(),
  getActiveUsersTrend: vi.fn(),
  getAdoptionByTeam: vi.fn(),
  getAnomalies: vi.fn(),
  getCostByModel: vi.fn(),
  getCostByRepo: vi.fn(),
  getCostByTeam: vi.fn(),
  getOrgAdoptionFunnel: vi.fn(),
  getOrgEffectiveness: vi.fn(),
  getOrgFrictionTrend: vi.fn(),
  getOrgSummary: vi.fn(),
  getOrgSummaryWithDelta: vi.fn(),
  getOrgTopTools: vi.fn(),
  getSessionFrequencyDistribution: vi.fn(),
  getSpendForecast: vi.fn(),
  getTeamBenchmarks: vi.fn(),
  getTeamModelGovernance: vi.fn(),
  getTeamSpendForecast: vi.fn(),
  getWeeklyCostTrend: vi.fn(),
  orgViewIsHidden: vi.fn(),
}));
const closed = vi.hoisted((): unknown[] => []);
const registerSpendClaims = vi.hoisted(() => vi.fn());

vi.mock('../src/lib/org-queries', () => q);
vi.mock('../src/lib/org-claims', async (original) => ({
  ...(await original<typeof import('../src/lib/org-claims')>()),
  registerSpendClaims,
}));
vi.mock('../src/lib/cohort-queries', () => ({ getOrgCohortFriction: async () => [] }));
vi.mock('../src/lib/projection-queries', () => ({
  getGuardMetrics: async () => ({}),
  getSpendActuals: async () => ({}),
}));
vi.mock('../src/lib/projections', async (original) => ({
  ...(await original<typeof import('../src/lib/projections')>()),
  listClosedProjections: async () => closed,
}));
vi.mock('../src/lib/roles', () => ({
  canViewIndividuals: () => false,
  isOrgAdmin: () => false,
  requireOrgViewer: async () => ({ orgRole: 'VIEWER_AGGREGATE' }),
}));
vi.mock('next/navigation', () => ({
  usePathname: () => '/org',
  useRouter: () => ({}),
  useSearchParams: () => new URLSearchParams(),
}));

const searchParams = Promise.resolve({});
const render = async (page: Promise<React.ReactNode>) => renderToStaticMarkup(await page);
const plain = (html: string) => html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ');

beforeEach(() => {
  vi.clearAllMocks();
  q.orgViewIsHidden.mockResolvedValue(false);
});

describe('org adoption', () => {
  const page = async (counts: (number | null)[]) => {
    q.getOrgSummary.mockResolvedValue({ activeUsers: 5, sessionCount: 9, totalCostUsd: 1 });
    q.getActiveUsersTrend.mockResolvedValue([]);
    q.getAdoptionByTeam.mockResolvedValue(held([]));
    q.getSessionFrequencyDistribution.mockResolvedValue(
      counts.map((userCount, i) => ({ bucket: `b${i}`, userCount })),
    );
    const { default: Adoption } = await import('../src/app/org/adoption/page');
    return plain(await render(Adoption({ searchParams })));
  };

  it('gives shares only of a complete distribution', async () => {
    expect(await page([3, 1])).toContain('3 developers · 75%');
    const partly = await page([3, null]);
    expect(partly).toContain('3 developers');
    expect(partly).not.toMatch(/developers? · \d+%/);
  });

  it('is empty only when there really were no sessions', async () => {
    expect(await page([0, 0])).toContain('No sessions in this period.');
    const all = await page([null, null]);
    expect(all).not.toContain('No sessions in this period.');
    expect(all).toContain('hidden to protect individuals');
  });
});

describe('org benchmarks', () => {
  it('calls a lower cost better, with the median as the reader sees it', async () => {
    q.getTeamBenchmarks.mockResolvedValue({
      medians: {
        avgCostPerSession: 2.123456,
        frictionP50: null,
        sessionsPerUserPerWeek: 4,
        toolSuccessRate: null,
      },
      teams: held([
        {
          avgCostPerSession: 1,
          frictionP50: null,
          sessionCount: 9,
          sessionsPerUserPerWeek: 4,
          teamName: 'A',
          teamSlug: 'a',
          toolSuccessRate: null,
          userCount: 4,
        },
      ]),
    });
    const { default: Benchmarks } = await import('../src/app/org/benchmarks/page');
    const labels = [
      ...(await render(Benchmarks({ searchParams }))).matchAll(/aria-label="([^"]*median[^"]*)"/g),
    ].map((m) => m[1]);
    expect(labels).toHaveLength(2);
    expect(labels.find((l) => l?.startsWith('$1.'))).toMatch(
      /better than the org median of \$2\.12\d?$/,
    );
    expect(labels.find((l) => l?.startsWith('4.0'))).toBe('4.0: close to the org median of 4.0');
  });
});

describe('the forecast on the org dashboard', () => {
  const claim = (developers: number | undefined) => ({
    metadata: developers === undefined ? {} : { developers },
    projectedHigh: 300,
    projectedLow: 200,
  });
  const page = async (month: number | undefined, spend: number | null) => {
    q.getOrgSummaryWithDelta.mockResolvedValue({
      current: {
        activeUsers: 5,
        cacheHitRate: 1,
        sessionCount: 9,
        teamCount: 1,
        totalCostUsd: 1,
        totalHours: 1,
      },
      deltas: {},
    });
    for (const list of [
      q.getCostByTeam,
      q.getCostByRepo,
      q.getCostByModel,
      q.getOrgTopTools,
      q.getWeeklyCostTrend,
      q.getOrgFrictionTrend,
      q.getTeamSpendForecast,
    ]) {
      list.mockResolvedValue(held([]));
    }
    q.getAnomalies.mockResolvedValue([]);
    q.getActiveBudget.mockResolvedValue(null);
    q.getOrgAdoptionFunnel.mockResolvedValue({
      enrolled: 0,
      everActive: 0,
      retained: 0,
      weeklyActive: 0,
    });
    q.getOrgEffectiveness.mockResolvedValue({
      frictionP50: null,
      frictionP90: null,
      high: 0,
      low: 0,
      medium: 0,
      shapeMix: {},
      shapes: held([]),
      total: 0,
    });
    q.getSpendForecast.mockResolvedValue({ last7Spend: spend, mtdSpend: spend });
    registerSpendClaims.mockResolvedValue({
      budget: undefined,
      month: claim(month),
      rolling30d: claim(5),
      teams: new Map(),
    });
    const { default: Dashboard } = await import('../src/app/org/dashboard/page');
    return plain(await render(Dashboard({ searchParams })));
  };

  it('follows the current numbers, and hides only a claim made by too few', async () => {
    // The month's claim was recorded on day 1 by one developer; the org is active now.
    for (const developers of [1, undefined]) {
      const shown = await page(developers, 70);
      expect(shown).toContain('Daily run rate $10.00');
      expect(shown).toContain('$200.00 – $300.00');
      expect(shown).toContain('This month (projected) Hidden');
    }
    expect(await page(5, 70)).toContain('This month (projected) $200.00 – $300.00');
  });

  it('does not say no month was checked when the check is hidden', async () => {
    expect(await page(5, 70)).toContain('No closed months with recorded projections yet.');
    closed.push({ metadata: {} });
    const shown = await page(5, 70);
    closed.length = 0;
    expect(shown).not.toContain('No closed months');
    expect(shown).toContain('1 projection.');
  });

  it('does not tell the reader to choose a longer period, which changes nothing', async () => {
    const shown = await page(5, null);
    expect(shown).toContain(
      'fewer than 3 developers were active in the last 7 days or this month.',
    );
    expect(shown).not.toContain('Choose a longer period');
  });
});
