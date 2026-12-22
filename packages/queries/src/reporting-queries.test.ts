import { afterEach, describe, expect, it, vi } from 'vitest';
import { reportCsv, reportMarkdown } from './reporting';

const empty = {
  activeMembers: 0,
  activeUsers: 0,
  cacheHitRate: 0,
  sessionCount: 0,
  totalCostUsd: 0,
  totalHours: 0,
};
const busy = {
  activeMembers: 3,
  activeUsers: 3,
  cacheHitRate: 40,
  sessionCount: 12,
  totalCostUsd: 8.5,
  totalHours: 6,
};
// Current period empty, prior period busy: every delta is -1.
const summary = {
  current: empty,
  deltas: Object.fromEntries(Object.keys(empty).map((k) => [k, -1])),
  prior: busy,
};

vi.mock('./org-queries', () => ({
  getCostByModel: vi.fn(async () => []),
  getOrgSummaryWithDelta: vi.fn(async () => summary),
  getOrgTopTools: vi.fn(async () => []),
  orgViewIsHidden: vi.fn(async () => false),
}));
vi.mock('./team-queries', () => ({
  getTeamModelMix: vi.fn(async () => []),
  getTeamSummaryWithDelta: vi.fn(async () => summary),
  getTeamTopTools: vi.fn(async () => []),
}));
vi.mock('./me-queries', () => ({}));

import { getOrgReport, getTeamReport } from './reporting-queries';

afterEach(() => vi.clearAllMocks());

describe('reports for a period with no activity', () => {
  it.each([
    ['org', () => getOrgReport(30, true)],
    ['team', () => getTeamReport({ days: 30, teamLabel: 'T', visibleIds: ['u'] })],
  ])('%s report shows the real prior values, never NaN', async (_scope, load) => {
    const report = await load();
    expect(report.metrics.map((m) => m.prior)).toEqual([8.5, 12, 6, 3, 40]);
    for (const text of [reportMarkdown(report), reportCsv(report)]) {
      expect(text).not.toContain('NaN');
      expect(text).toContain('$8.50');
    }
  });
});
