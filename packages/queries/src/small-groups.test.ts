import { beforeEach, describe, expect, it, vi } from 'vitest';
import { getOrgCohortFriction } from './cohort-queries';
import { configureQueries } from './db';
import { getTeamEffectivenessDistribution } from './effectiveness-queries';
import { getKnowledgeTopics } from './knowledge-queries';
import { getOrgEffectiveness } from './org-queries';
import { getPromptIntents } from './prompt-queries';
import { groupIsShown, hiddenNote, holdBack } from './small-groups';

const mockPrisma = vi.hoisted(() => ({ $queryRaw: vi.fn() }));

vi.mock('@ai-agents-observability/db', async (orig) => ({
  ...(await orig<typeof import('@ai-agents-observability/db')>()),
  createClient: vi.fn(() => mockPrisma),
  withInteractiveOnly: <T>(c: T): T => c,
}));

const SINCE = new Date('2026-01-01T00:00:00Z');

beforeEach(() => {
  configureQueries({ databaseUrl: 'postgresql://test:test@x:5432/x' });
  mockPrisma.$queryRaw.mockReset();
});

describe('holdBack', () => {
  const row = (name: string, ...user_ids: string[]) => ({ name, user_ids });
  const names = (rows: ReturnType<typeof row>[], canView = false) =>
    holdBack(rows, canView, (r) => r.name, { name: (r) => r.name });

  it('hides a small group and the next smallest, so the total does not give it away', () => {
    const out = names([
      row('big', 'a', 'b', 'c', 'd', 'e'),
      row('mid', 'a', 'b', 'f'),
      row('solo', 'z'),
    ]);
    expect([...out]).toEqual(['big']);
    expect(out.hidden).toEqual({ count: 2, names: ['mid', 'solo'] });
    expect(hiddenNote(out.hidden)).toBe(
      'Hidden to protect individuals (fewer than 3 developers): mid, solo.',
    );
  });

  it('hides no more once the hidden rows are together about 3 developers', () => {
    const out = names([row('big', 'a', 'b', 'c'), row('x', 'x'), row('y', 'y'), row('z', 'z')]);
    expect([...out]).toEqual(['big']);
  });

  it('keeps a row about nobody, and everything for a reader who may see individuals', () => {
    expect([...names([row('empty'), row('big', 'a', 'b', 'c')])]).toEqual(['empty', 'big']);
    expect([...names([row('solo', 'z')], true)]).toEqual(['solo']);
  });

  it('applies the same threshold to one number', () => {
    expect([0, 1, 2, 3].map((n) => groupIsShown(n, false))).toEqual([true, false, false, true]);
  });
});

describe('aggregates hold back groups small enough to describe one person', () => {
  it('cohort friction: needs 3 developers and 5 scored sessions', async () => {
    const cohort = (month: string, users: number, scored: number, median: number | null = 0.4) => ({
      cohort_month: month,
      median_friction: median,
      scored_sessions: BigInt(scored),
      user_count: BigInt(users),
    });
    mockPrisma.$queryRaw.mockResolvedValue([
      cohort('2026-01', 2, 50),
      cohort('2026-02', 9, 4),
      cohort('2026-03', 9, 9, null),
      cohort('2026-04', 3, 5),
    ]);
    expect(await getOrgCohortFriction(SINCE)).toEqual([
      { cohortMonth: '2026-04', medianFriction: 0.4, scoredSessions: 5, userCount: 3 },
    ]);
  });

  // Row 0: one developer. Row 1: two sessions. Row 2: exactly at both thresholds.
  const clusters = {
    sessions_0: 40n,
    sessions_1: 2n,
    sessions_2: 3n,
    total_sessions: 45n,
    users_0: 1n,
    users_1: 2n,
    users_2: 3n,
  };

  it('knowledge topics: needs 3 sessions and 3 developers, and counts what it held back', async () => {
    mockPrisma.$queryRaw.mockResolvedValue([clusters]);
    const r = await getKnowledgeTopics(SINCE);
    expect(r.topics.map((t) => [t.sessionCount, t.userCount])).toEqual([[3, 3]]);
    expect(r).toMatchObject({ suppressed: 2, totalSessions: 45 });
  });

  it('prompt intents: the same thresholds, so no cost or friction of one developer', async () => {
    mockPrisma.$queryRaw.mockResolvedValue([{ ...clusters, cost_0: 99, friction_0: 0.9 }]);
    const r = await getPromptIntents(SINCE);
    expect(r.intents.map((t) => [t.sessionCount, t.userCount])).toEqual([[3, 3]]);
    expect(r).toMatchObject({ suppressed: 2, totalSessions: 45 });
  });

  it.each([
    ['org', () => getOrgEffectiveness(SINCE, false)],
    ['team', () => getTeamEffectivenessDistribution(['u1'], { since: SINCE })],
  ])('%s friction percentiles: null below 5 scored sessions', async (_n, load) => {
    const pct = (count: bigint) => [{ count, p25: 0.1, p50: 0.2, p75: 0.3, users: 3n }];
    mockPrisma.$queryRaw.mockResolvedValueOnce(pct(4n)).mockResolvedValueOnce([]);
    expect(await load()).toMatchObject({ friction: null, scoredSessions: 4 });
    mockPrisma.$queryRaw.mockResolvedValueOnce(pct(5n)).mockResolvedValueOnce([]);
    expect(await load()).toMatchObject({ friction: { p25: 0.1, p50: 0.2, p75: 0.3 } });
  });
});
