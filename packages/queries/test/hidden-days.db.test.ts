import { createClient, type PrismaClient, withInteractiveOnly } from '@ai-agents-observability/db';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { setQueriesDbForTesting } from '../src/db';
import { trendDayName } from '../src/hidden-days';
import { getOrgSummaryWithDelta, getWeeklyCostTrend } from '../src/org-queries';
import type { ReportDigest } from '../src/reporting';
import { getOrgReport, getOrgReportAnalytics } from '../src/reporting-queries';
import { getOrgCostDuration } from '../src/scatter-queries';
import { hiddenNote, shownRows } from '../src/small-groups';
import { getOrgActivityHeatmap, getOrgTrends } from '../src/trend-queries';
import { whoCanBeWorkedOut } from './subtracting-reader';

const DATABASE_URL = process.env.DATABASE_URL;
const RUN_DB_TESTS = process.env.RUN_DB_TESTS === '1' && !!DATABASE_URL;
const DAY = 86_400_000;

// An org viewer who asks for every period, filter and report there is, keeps all the numbers
// and subtracts them from each other. Everything is asked at about the same moment: comparing a
// page with itself an hour later is a limit docs/reporting.md states.
describe.skipIf(!RUN_DB_TESTS)('days and totals, subtracted (real Postgres)', () => {
  let prisma: PrismaClient;
  const tag = Math.random().toString(36).slice(2, 8);
  const id = (kind: number, n: number) =>
    `00000000-0000-4000-8000-0000d${kind}${String(n).padStart(6, '0')}`;
  const people = Array.from({ length: 8 }, (_, n) => id(1, n));
  const OPTED_OUT = people[7] as string;
  const repos = [id(2, 0), id(2, 1)];
  type Session = { at: Date; cost: number; user: string };
  let sessions: Session[] = [];

  let seed = 20_261;
  const rnd = (n: number) => {
    seed = (seed * 48271) % 2147483647;
    return seed % n;
  };

  const wipe = async () => {
    await prisma.session.deleteMany({ where: { userId: { in: people } } });
    await prisma.repo.deleteMany({ where: { id: { in: repos } } });
    await prisma.user.deleteMany({ where: { id: { in: people } } });
  };

  async function store(list: Session[]) {
    await prisma.session.deleteMany({ where: { userId: { in: people } } });
    await prisma.session.createMany({
      data: list.map((s, n) => ({
        agentType: 'CLAUDE_CODE' as const,
        cwd: '/tmp',
        endedAt: new Date(s.at.getTime() + 60_000),
        lastEventAt: new Date(s.at.getTime() + 60_000),
        primaryModel: `m${n % 3}`,
        repoId: repos[n % 3] ?? null,
        sessionId: id(3, n),
        startedAt: s.at,
        status: 'COMPLETED' as const,
        totalCostUsd: s.cost,
        userId: s.user,
      })),
    });
    sessions = list.filter((s) => s.user !== OPTED_OUT);
  }

  beforeAll(async () => {
    prisma = createClient(DATABASE_URL as string);
    setQueriesDbForTesting(withInteractiveOnly(prisma), prisma);
    await wipe();
    for (const [i, userId] of people.entries()) {
      await prisma.user.create({
        data: {
          githubLogin: `d${i}-${tag}`,
          id: userId,
          ...(userId === OPTED_OUT && {
            visibilityPolicy: { create: { shareMetadataWithOrg: false } },
          }),
        },
      });
    }
    for (const [i, repoId] of repos.entries()) {
      await prisma.repo.create({
        data: { githubName: `d${i}-${tag}`, githubOwner: `o-${tag}`, id: repoId },
      });
    }
  }, 60_000);

  afterAll(async () => {
    await wipe();
    await prisma.$disconnect();
  });

  /** A few people a day, fewer on some, at hours all over the day. Costs are whole cents. */
  const randomSessions = (now: number): Session[] =>
    Array.from({ length: 100 }, (_, back) => {
      const chance = rnd(5) > 0 ? 6 : 1;
      return people.flatMap((user) =>
        rnd(10) < chance
          ? [{ at: new Date(now - back * DAY - rnd(DAY)), cost: (1 + rnd(500)) / 100, user }]
          : [],
      );
    }).flat();

  /** Everything the reader gets: the sessions each number says it adds up. */
  async function everythingAsked(now: number) {
    const answers: Set<number>[] = [];
    const statusOf = new Map<string, string>();
    const which = (is: (s: Session) => boolean) =>
      new Set(sessions.flatMap((s, i) => (is(s) ? [i] : [])));
    const take = (what: Set<number>, cost: number, count?: number) => {
      // The number has to be what the test takes it for, or the reader knows more than we play.
      expect(cost).toBeCloseTo(
        [...what].reduce((n, i) => n + (sessions[i]?.cost ?? 0), 0),
        4,
      );
      if (count !== undefined) {
        expect(count).toBe(what.size);
      }
      answers.push(what);
    };
    const onDay = (day: string) => which((s) => trendDayName(s.at) === day);
    const status = (day: string, is: string) => {
      expect(statusOf.get(day) ?? is, day).toBe(is);
      statusOf.set(day, is);
    };

    for (let n = 0; n < 40; n++) {
      const until = new Date(now - rnd(80) * DAY - rnd(DAY));
      const since = new Date(until.getTime() - rnd(12) * DAY - rnd(DAY));
      const repo = rnd(2) === 0 ? `o-${tag}/d${rnd(2)}-${tag}` : undefined;
      const rows = await getOrgTrends(since, false, { repo, until });
      for (const row of shownRows(rows)) {
        const day = trendDayName(row.day);
        take(onDay(day), row.costUsd, row.sessionCount);
        status(day, 'shown');
        expect(row.models).toHaveLength(1);
      }
      for (const day of rows.hidden?.names ?? []) {
        status(day, 'hidden');
      }
    }
    for (const days of [7, 30, 90]) {
      const from = now - days * DAY;
      const report: ReportDigest = await getOrgReport(days, false);
      const analytics = await getOrgReportAnalytics(days, false);
      const [cost, count] = report.metrics;
      take(
        which((s) => s.at.getTime() >= from),
        cost?.current ?? -1,
        count?.current,
      );
      if (cost?.prior !== null && cost?.prior !== undefined) {
        const before = which((s) => s.at.getTime() < from && s.at.getTime() >= from - days * DAY);
        take(before, cost.prior, count?.prior ?? undefined);
      }
      expect(analytics.heatmap).toBeNull();
      expect(analytics.notes.join(' ')).toContain('Activity by hour is for org admins only');
      for (const row of shownRows(analytics.trends)) {
        take(onDay(trendDayName(row.day)), row.costUsd, row.sessionCount);
        status(trendDayName(row.day), 'shown');
      }
      const { current } = await getOrgSummaryWithDelta(days, false);
      expect(current.totalCostUsd).toBeCloseTo(cost?.current ?? -1, 4);
    }
    // Cost against duration has no repo filter for the reader either.
    const from = new Date(now - 30 * DAY);
    const ofRepo = { repo: `o-${tag}/d0-${tag}`, until: new Date(now) };
    expect(await getOrgCostDuration(from, false, ofRepo)).toEqual(
      await getOrgCostDuration(from, false, { until: ofRepo.until }),
    );
    for (const { costUsd, day } of shownRows(await getWeeklyCostTrend(false))) {
      const inWeek = which(
        (s) =>
          s.at >= day &&
          s.at.getTime() < day.getTime() + 7 * DAY &&
          s.at.getTime() >= Math.floor((now - 84 * DAY) / DAY) * DAY &&
          statusOf.get(trendDayName(s.at)) === 'shown',
      );
      take(inWeek, costUsd);
    }
    return { answers, statusOf };
  }

  it('nothing is about one or two people, over many periods, repos and reports', async () => {
    let hidden = 0;
    let shown = 0;
    for (let round = 0; round < 4; round++) {
      await store(randomSessions(Date.now()));
      const { answers, statusOf } = await everythingAsked(Date.now());
      const who = whoCanBeWorkedOut(
        sessions.map((s) => s.user),
        answers,
      );
      expect(who).toBeNull();
      hidden += [...statusOf.values()].filter((s) => s === 'hidden').length;
      shown += [...statusOf.values()].filter((s) => s === 'shown').length;
    }
    // Hiding every day would pass the check above. Counted over all rounds, because the days a
    // round shows depend on the time of day it runs at: 24 to 65 in one, never under 130 in four.
    expect(shown).toBeGreaterThan(100);
    expect(hidden).toBeGreaterThan(10);
  }, 120_000);

  it('a day hidden beside another one stays hidden when it is asked for alone', async () => {
    // Nov 22 and 29 of the report: day 20 is one person's, day 19 goes with it.
    const noon = Math.floor(Date.now() / DAY) * DAY - DAY / 2;
    const on = (back: number, users: string[]) =>
      users.map((user) => ({ at: new Date(noon - back * DAY), cost: 1, user }));
    const team = people.slice(0, 5);
    await store(
      [18, 19, 21, 22, 23].flatMap((back) => on(back, team)).concat(on(20, team.slice(0, 1))),
    );
    const name = (back: number) => trendDayName(new Date(noon - back * DAY));
    const ask = (from: number, to: number) =>
      getOrgTrends(new Date(noon - from * DAY), false, { until: new Date(noon - to * DAY) });
    const wide = await ask(23, 18);
    expect(wide.hidden).toMatchObject({ count: 2, others: { names: [name(19)] } });
    expect(hiddenNote(wide.hidden, 'day')).toBe(
      `Hidden to protect individuals (fewer than 3 developers): ${name(20)}. Also hidden, so that this cannot be worked out: ${name(19)}.`,
    );
    expect((await ask(19, 19)).hidden?.names).toEqual([name(19)]);
    expect(shownRows(await ask(19, 19))).toEqual([]);
    // An admin gets all of it, and by the hour.
    const since = new Date(noon - 23 * DAY - 1);
    expect(shownRows(await getOrgTrends(since, true))).toHaveLength(6);
    expect(
      (await getOrgActivityHeatmap(since, true))?.reduce((n, c) => n + c.sessionCount, 0),
    ).toBe(26);
  });
});
