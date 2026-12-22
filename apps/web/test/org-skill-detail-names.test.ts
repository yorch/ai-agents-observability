import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';

// Design 8.1: viewer_aggregate sees org-wide aggregates, never named people.
const orgRole = vi.hoisted(() => ({ current: 'VIEWER_AGGREGATE' }));
const topUsers = vi.hoisted(() =>
  vi.fn(async () => [
    { displayName: 'Named Person', githubLogin: 'named', invocationCount: 5, sessionCount: 2 },
  ]),
);

vi.mock('../src/lib/roles', () => ({
  canViewIndividuals: (role: string) => role === 'ORG_ADMIN',
  requireOrgViewer: async () => ({ orgRole: orgRole.current, user: { id: 'u' } }),
}));
vi.mock('../src/lib/org-queries', () => ({
  getOrgSkillCostComparison: async () => [],
  getOrgSkillDailyTrend: async () => [{ day: new Date('2026-03-01'), invocationCount: 5 }],
  getOrgSkillTopUsers: topUsers,
  getSkillRoi: async () => [],
  getSkillUsage: async () => [],
  orgViewIsHidden: async () => false,
  orgVisibleUserIds: async () => [],
}));
vi.mock('../src/lib/subject-quality-queries', () => ({
  getSkillQuality: async () => [],
  getSubjectScoreSeries: async () => [],
}));
vi.mock('../src/lib/attribution-coverage', () => ({ getAttributionCoverage: async () => null }));
vi.mock('../src/components/CostAttributionNote', () => ({ CostAttributionNote: () => null }));
vi.mock('../src/components/team-org/SubjectQualityPanel', () => ({
  SubjectQualityPanel: () => null,
}));
vi.mock('../src/components/team-org/DateRangePicker', () => ({ DateRangePicker: () => null }));

import Page from '../src/app/org/skills/[kind]/[name]/page';

async function render(role: string): Promise<string> {
  orgRole.current = role;
  topUsers.mockClear();
  return renderToStaticMarkup(
    await Page({
      params: Promise.resolve({ kind: 'skill', name: 'review' }),
      searchParams: Promise.resolve({}),
    }),
  );
}

describe('org skill detail top users', () => {
  it.each(['VIEWER_AGGREGATE', 'INVESTIGATOR'])(
    '%s gets no names, and they are not read',
    async (r) => {
      expect(await render(r)).not.toContain('Named Person');
      expect(topUsers).not.toHaveBeenCalled();
    },
  );

  it('an org admin sees them', async () => {
    expect(await render('ORG_ADMIN')).toContain('Named Person');
  });
});
