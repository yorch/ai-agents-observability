import { beforeEach, describe, expect, it, vi } from 'vitest';
import { configureQueries } from './db';
import { shownRows } from './small-groups';

beforeEach(() => {
  configureQueries({ databaseUrl: 'postgresql://test:test@x:5432/x' });
});

const mockPrisma = {
  $queryRaw: vi.fn(),
};

vi.mock('@ai-agents-observability/db', () => ({
  createClient: vi.fn(() => mockPrisma),
  Prisma: {
    empty: { strings: [''], values: [] },
    sql: (strings: TemplateStringsArray, ...values: unknown[]) => ({ strings, values }),
  },
  // Identity: these suites assert on the mock client's calls. That the real
  // extension actually filters is proven by test/run-kind-coverage.test.ts
  // and against a live database, not here.
  withInteractiveOnly: <T>(c: T): T => c,
}));

beforeEach(() => {
  mockPrisma.$queryRaw.mockReset();
});

describe('getOrgRoiSummary', () => {
  it('derives cost-per-merged-PR, reverted share, and CI-clean rate', async () => {
    mockPrisma.$queryRaw.mockResolvedValueOnce([
      {
        ci_failed_merged_prs: 2n,
        clean_merged_prs: 8n,
        merged_prs: 10n,
        merged_spend: 50,
        reverted_prs: 1n,
        reverted_spend: 12,
        total_spend: 60,
      },
    ]);

    const { getOrgRoiSummary } = await import('./roi-queries');
    const r = await getOrgRoiSummary(new Date('2026-01-01'), true);

    expect(r.totalSpendUsd).toBe(60);
    expect(r.mergedPrs).toBe(10);
    expect(r.costPerMergedPr).toBeCloseTo(5); // 50 / 10
    expect(r.revertedSpendUsd).toBe(12);
    expect(r.revertedSpendShare).toBeCloseTo(0.2); // 12 / 60
    expect(r.revertedPrs).toBe(1);
    expect(r.ciCleanMergeRate).toBeCloseTo(0.8); // 8 / 10
  });

  it('avoids division by zero with no merged PRs or spend', async () => {
    mockPrisma.$queryRaw.mockResolvedValueOnce([
      {
        ci_failed_merged_prs: 0n,
        clean_merged_prs: 0n,
        merged_prs: 0n,
        merged_spend: 0,
        reverted_prs: 0n,
        reverted_spend: 0,
        total_spend: 0,
      },
    ]);

    const { getOrgRoiSummary } = await import('./roi-queries');
    const r = await getOrgRoiSummary(new Date('2026-01-01'), true);

    expect(r.costPerMergedPr).toBe(0);
    expect(r.revertedSpendShare).toBe(0);
    expect(r.ciCleanMergeRate).toBe(0);
  });
});

describe('getCiCostCorrelation', () => {
  it('maps clean vs CI-failed counts and average costs', async () => {
    mockPrisma.$queryRaw.mockResolvedValueOnce([
      { avg_cost: 1.5, clean: true, count: 20n, user_ids: ['a'] },
      { avg_cost: 4.2, clean: false, count: 5n, user_ids: ['a'] },
    ]);

    const { getCiCostCorrelation } = await import('./roi-queries');
    const r = await getCiCostCorrelation(new Date('2026-01-01'), true);

    expect(r.cleanCount).toBe(20);
    expect(r.cleanAvgCost).toBeCloseTo(1.5);
    expect(r.failedCount).toBe(5);
    expect(r.failedAvgCost).toBeCloseTo(4.2);
  });

  it('gives 0, not hidden, when there are no PRs', async () => {
    mockPrisma.$queryRaw.mockResolvedValueOnce([]);

    const { getCiCostCorrelation } = await import('./roi-queries');
    const r = await getCiCostCorrelation(new Date('2026-01-01'), true);

    expect(r.cleanAvgCost).toBe(0);
    expect(r.failedAvgCost).toBe(0);
  });
});

describe('getJiraSpend', () => {
  it('maps dual-grain (PR + session) Jira-key spend rows with issue metadata', async () => {
    mockPrisma.$queryRaw.mockResolvedValueOnce([
      {
        issue_type: 'Story',
        jira_key: 'PROJ-1',
        merged_prs: 3n,
        pr_cost: 9.5,
        pr_count: 4n,
        session_cost: 12.25,
        session_count: 6n,
        status: 'In Progress',
        summary: 'Build the widget',
      },
      {
        issue_type: null,
        jira_key: 'PROJ-2',
        merged_prs: null,
        pr_cost: null,
        pr_count: null,
        session_cost: 2,
        session_count: 1n,
        status: null,
        summary: null,
      },
    ]);

    const { getJiraSpend } = await import('./roi-queries');
    const { tickets } = await getJiraSpend(new Date('2026-01-01'), true);
    const rows = shownRows(tickets);

    expect(rows).toHaveLength(2);
    expect(rows[0]).toEqual({
      issueType: 'Story',
      jiraKey: 'PROJ-1',
      mergedPrs: 3,
      prCount: 4,
      sessionCostUsd: 12.25,
      sessionCount: 6,
      status: 'In Progress',
      summary: 'Build the widget',
      totalCostUsd: 9.5,
    });
    // Session-only ticket (never reached a PR): PR-side aggregates coerce to 0.
    expect(rows[1]).toMatchObject({
      jiraKey: 'PROJ-2',
      mergedPrs: 0,
      prCount: 0,
      sessionCostUsd: 2,
      sessionCount: 1,
      totalCostUsd: 0,
    });
  });
});

describe('getRoiByRepo', () => {
  it('derives per-repo cost/PR, revert rate, and CI-clean rate', async () => {
    mockPrisma.$queryRaw.mockResolvedValueOnce([
      {
        clean_merged_prs: 3n,
        merged_prs: 4n,
        merged_spend: 20,
        repo_name: 'web',
        repo_owner: 'acme',
        reverted_prs: 1n,
      },
    ]);

    const { getRoiByRepo } = await import('./roi-queries');
    const rows = shownRows(await getRoiByRepo(new Date('2026-01-01'), true));

    expect(rows).toHaveLength(1);
    const r = rows[0];
    expect(r?.repoOwner).toBe('acme');
    expect(r?.repoName).toBe('web');
    expect(r?.mergedPrs).toBe(4);
    expect(r?.costPerMergedPr).toBeCloseTo(5); // 20 / 4
    expect(r?.revertRate).toBeCloseTo(0.25); // 1 / 4
    expect(r?.ciCleanRate).toBeCloseTo(0.75); // 3 / 4
  });
});
