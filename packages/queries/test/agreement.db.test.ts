import {
  createClient,
  Prisma,
  type PrismaClient,
  withInteractiveOnly,
} from '@ai-agents-observability/db';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { setQueriesDbForTesting } from '../src/db';
import { getUserCacheSummary } from '../src/insights-queries';
import * as me from '../src/me-queries';
import * as org from '../src/org-queries';
import { getOrgOversight } from '../src/oversight-queries';
import { getAgentPrProvenance } from '../src/pr-provenance-queries';
import { getUserPRs } from '../src/pr-queries';
import { getOutcomesByFrictionBand } from '../src/quality-queries';
import { getOrgReport, getOrgReportAnalytics } from '../src/reporting-queries';
import { getOrgCostDuration } from '../src/scatter-queries';
import * as security from '../src/security-queries';
import * as sessions from '../src/sessions-queries';
import { type Held, shownRows } from '../src/small-groups';
import * as quality from '../src/subject-quality-queries';
import * as team from '../src/team-queries';
import * as trends from '../src/trend-queries';

const DATABASE_URL = process.env.DATABASE_URL;
const RUN_DB_TESTS = process.env.RUN_DB_TESTS === '1' && !!DATABASE_URL;

const sum = <T>(rows: T[], pick: (row: T) => number) => rows.reduce((n, r) => n + pick(r), 0);

// The same thing over the same period must be the same number on every page, and a number
// about one or two developers must not reach a reader who may only see aggregates. Both
// are decided in SQL, so this runs against a real database.
describe.skipIf(!RUN_DB_TESTS)('pages agree, and small groups stay hidden (real Postgres)', () => {
  let prisma: PrismaClient;
  const tag = Math.random().toString(36).slice(2, 8);
  const id = (n: number) => `00000000-0000-4000-8000-0000a9ee${String(n).padStart(4, '0')}`;
  const [ANN, BEN, CAT, SOLO, OUT, LEFT] = [1, 2, 3, 4, 5, 6].map(id) as [
    string,
    string,
    string,
    string,
    string,
    string,
  ];
  const people = [ANN, BEN, CAT, SOLO, OUT, LEFT];
  const [BIG_TEAM, SOLO_TEAM] = [id(21), id(22)];
  const [BIG_REPO, SOLO_REPO] = [id(31), id(32)];
  const since = new Date(Date.now() - 7 * 86_400_000);
  const start = new Date(Date.now() - 3 * 3_600_000);
  const at = (min: number) => new Date(start.getTime() + min * 60_000);

  async function cleanup(): Promise<void> {
    const repos = [BIG_REPO, SOLO_REPO];
    await prisma.$executeRaw`DELETE FROM events WHERE user_id = ANY(${people}::uuid[])`;
    await prisma.$executeRaw`DELETE FROM session_pr_links WHERE repo_id = ANY(${repos}::uuid[])`;
    await prisma.$executeRaw`DELETE FROM pr_rollups WHERE repo_id = ANY(${repos}::uuid[])`;
    await prisma.$executeRaw`DELETE FROM pull_requests WHERE repo_id = ANY(${repos}::uuid[])`;
    await prisma.session.deleteMany({ where: { userId: { in: people } } });
    await prisma.repo.deleteMany({ where: { id: { in: repos } } });
    await prisma.team.deleteMany({ where: { id: { in: [BIG_TEAM, SOLO_TEAM] } } });
    await prisma.user.deleteMany({ where: { id: { in: people } } });
  }

  /** $3 in all: $2 by the primary model, $1 by a subagent's. Two tool calls. */
  async function session(n: number, userId: string, repoId: string, extra: object = {}) {
    const sessionId = id(100 + n);
    await prisma.session.create({
      data: {
        agentType: 'CLAUDE_CODE',
        cwd: '/tmp',
        endedAt: at(30),
        frictionScore: 0.1,
        lastEventAt: at(30),
        primaryModel: `big-${tag}`,
        repoId,
        sessionId,
        startedAt: at(n),
        status: 'COMPLETED',
        toolCallCount: 2,
        totalCacheRead: 300n,
        totalCostUsd: 3,
        totalInputTokens: 100n,
        userId,
        ...extra,
      },
    });
    const event = (row: { cost?: number; model?: string; tool?: string; type: string }) =>
      prisma.$executeRaw`
        INSERT INTO events (event_id, session_id, user_id, ts, agent_type, event_type,
          turn_number, model, cost_usd, input_tokens, tool_name, tool_category, tool_use_id)
        VALUES (gen_random_uuid(), ${sessionId}::uuid, ${userId}::uuid, ${at(n)}, 'CLAUDE_CODE',
          ${row.type}, 1, ${row.model ?? null}, ${row.cost ?? null}, ${row.cost ? 10 : null},
          ${row.tool ?? null}, ${row.tool ? 'exec' : null}, ${row.tool ? `${row.tool}-${n}` : null})`;
    await event({ cost: 2, model: `big-${tag}`, type: 'Stop' });
    await event({ cost: 1, model: `small-${tag}`, type: 'SubagentStop' });
    for (const tool of ['Bash', 'Grep']) {
      await event({ tool, type: 'PreToolUse' });
      await event({ tool, type: 'PostToolUse' });
    }
    return sessionId;
  }

  beforeAll(async () => {
    prisma = createClient(DATABASE_URL as string);
    setQueriesDbForTesting(withInteractiveOnly(prisma), prisma);
    await cleanup();
    for (const [i, userId] of people.entries()) {
      await prisma.user.create({
        data: {
          deactivatedAt: userId === LEFT ? new Date() : null,
          githubLogin: `p${i}-${tag}`,
          id: userId,
          ...(userId === OUT
            ? {
                visibilityPolicy: {
                  create: { shareMetadataWithOrg: false, shareMetadataWithTeam: false },
                },
              }
            : {}),
        },
      });
    }
    const addTeam = (teamId: string, name: string, members: string[]) =>
      prisma.team.create({
        data: {
          githubId: BigInt(800_000_000 + Math.floor(Math.random() * 1e8)),
          githubSlug: `${name}-${tag}`,
          id: teamId,
          members: { create: members.map((userId) => ({ roleInTeam: 'MEMBER', userId })) },
          name: `${name}-${tag}`,
        },
      });
    await addTeam(BIG_TEAM, 'big', [ANN, BEN, CAT, OUT, LEFT]);
    await addTeam(SOLO_TEAM, 'solo', [SOLO]);
    for (const [repoId, name] of [
      [BIG_REPO, 'big'],
      [SOLO_REPO, 'solo'],
    ] as const) {
      await prisma.repo.create({
        data: { githubName: `${name}-${tag}`, githubOwner: `o-${tag}`, id: repoId },
      });
    }
    await session(1, ANN, BIG_REPO);
    await session(2, BEN, BIG_REPO);
    await session(3, CAT, BIG_REPO);
    await session(4, SOLO, SOLO_REPO);
    await session(5, OUT, BIG_REPO);
    const linked = [id(101), id(105)];
    for (const [prNumber, state] of [
      [1, 'OPEN'],
      [2, 'MERGED'],
    ] as const) {
      await prisma.pullRequest.create({
        data: {
          authorGithubLogin: `p0-${tag}`,
          githubId: BigInt(700_000_000 + prNumber + Math.floor(Math.random() * 1e8)),
          mergedAt: state === 'MERGED' ? at(60) : null,
          openedAt: start,
          prNumber,
          repoId: BIG_REPO,
          state,
        },
      });
      for (const sessionId of linked) {
        await prisma.sessionPRLink.create({
          data: { linkSource: 'MANUAL', prNumber, repoId: BIG_REPO, sessionId },
        });
      }
    }
    await prisma.pRRollup.create({
      data: {
        contributingSessionIds: linked,
        contributingUserIds: [ANN, OUT],
        prNumber: 2,
        repoId: BIG_REPO,
        totalCostUsd: 6,
      },
    });
  }, 60_000);

  afterAll(async () => {
    await cleanup();
    await prisma.$disconnect();
  });

  it('one developer: summary, model mix, trends and tools agree', async () => {
    const summary = await me.getUsageSummary(ANN, since);
    expect(summary).toMatchObject({ sessionCount: 1, totalCostUsd: 3 });
    const mix = await me.getModelMix(ANN, since);
    expect(mix.map((m) => [m.model, m.costUsd])).toEqual([
      [`big-${tag}`, 2],
      [`small-${tag}`, 1],
    ]);
    const days = await trends.getUserTrends(ANN, since);
    expect(sum(days, (d) => d.costUsd)).toBe(3);
    expect(sum(await me.getTopTools(ANN, since, 100), (t) => t.callCount)).toBe(2);
  });

  it('team: summary, model mix, trends and tools agree', async () => {
    const { totalCount, visibleIds } = await team.resolveTeamVisibility(BIG_TEAM);
    expect([totalCount, visibleIds.length]).toEqual([4, 3]);
    expect(await team.getTeamRoster(BIG_TEAM, since)).toHaveLength(4);
    const { current } = await team.getTeamSummaryWithDelta(7, visibleIds);
    expect(current).toMatchObject({ sessionCount: 3, totalCostUsd: 9 });
    const mix = await team.getTeamModelMix(since, visibleIds);
    expect(sum(mix, (m) => m.costUsd)).toBe(9);
    expect(sum(await trends.getTeamTrends(visibleIds, since), (d) => d.costUsd)).toBe(9);
    expect(sum(await team.getTeamTopTools(since, visibleIds, 100), (t) => t.callCount)).toBe(6);
  });

  it('org: every page has the same sessions, cost, model cost and tool calls', async () => {
    const all = await org.getOrgSummary(since);
    const { current } = await org.getOrgSummaryWithDelta(7, true);
    expect(current.sessionCount).toBe(all.sessionCount);
    expect(current.totalCostUsd).toBeCloseTo(all.totalCostUsd, 6);

    const models = shownRows(await org.getCostByModel(since, true));
    expect(sum(models, (m) => m.costUsd)).toBeCloseTo(all.totalCostUsd, 4);
    const detail = shownRows(await org.getOrgModelDetail(since, true));
    expect(sum(detail, (m) => m.totalCostUsd)).toBeCloseTo(all.totalCostUsd, 4);
    expect(detail.find((m) => m.model === `small-${tag}`)?.totalCostUsd).toBe(4);

    const days = shownRows(await trends.getOrgTrends(since, true));
    expect(sum(days, (d) => d.sessionCount)).toBe(all.sessionCount);
    expect(sum(days, (d) => d.costUsd)).toBeCloseTo(all.totalCostUsd, 4);

    const top = shownRows(await org.getOrgTopTools(since, true, 10_000));
    const stats = shownRows(await org.getToolStats(since, true, 10_000));
    for (const name of ['Bash', 'Grep']) {
      expect(top.find((t) => t.toolName === name)?.callCount).toBe(
        stats.find((t) => t.toolName === name)?.callCount,
      );
    }
    const report = await getOrgReport(7, true);
    expect(report.metrics.find((m) => m.label === 'Sessions')?.current).toBe(all.sessionCount);
  });

  it('org: the headline of a model is the same for a team, a repo and the org', async () => {
    const teams = shownRows(await org.getCostByTeam(since, true));
    expect(teams.find((t) => t.teamSlug === `big-${tag}`)).toMatchObject({
      costUsd: 9,
      sessionCount: 3,
      userCount: 3,
    });
    const repos = shownRows(await org.getCostByRepo(since, true));
    expect(repos.find((r) => r.repoName === `solo-${tag}`)).toMatchObject({ costUsd: 3 });
  });

  it('an aggregate-only reader never gets a row about one developer', async () => {
    const view = (canView: boolean) =>
      Promise.all([
        org.getCostByTeam(since, canView),
        org.getAdoptionByTeam(since, canView),
        org.getTeamSpendForecast(since, canView),
      ]);
    const solo = `solo-${tag}`;
    const slugs = (rows: Held<{ teamSlug: string }>) => shownRows(rows).map((r) => r.teamSlug);
    expect((await view(true)).map((rows) => slugs(rows).includes(solo))).toEqual([
      true,
      true,
      true,
    ]);
    for (const rows of await view(false)) {
      expect(slugs(rows)).not.toContain(solo);
      expect(rows.hidden?.count).toBeGreaterThanOrEqual(1);
    }
    const repos = await org.getCostByRepo(since, false);
    expect(shownRows(repos).map((r) => r.repoName)).not.toContain(solo);
    // One hidden repo next to the total is that total minus the others.
    expect(repos.hidden?.count).toBeGreaterThanOrEqual(2);

    expect(await org.orgViewIsHidden(since, false, { repo: `o-${tag}/${solo}` })).toBe(true);
    expect(await org.orgViewIsHidden(since, true, { repo: `o-${tag}/${solo}` })).toBe(false);
    expect(await org.orgViewIsHidden(since, false)).toBe(false);
    // Nobody here has worked this far back but one developer.
    const old = await session(9, SOLO, SOLO_REPO, {
      endedAt: new Date(Date.UTC(2001, 0, 2, 1)),
      startedAt: new Date(Date.UTC(2001, 0, 2)),
    });
    const past = { until: new Date(Date.UTC(2001, 0, 3)) };
    expect(await org.orgViewIsHidden(new Date(Date.UTC(2001, 0, 1)), false, past)).toBe(true);
    const day = await trends.getOrgTrends(new Date(Date.UTC(2001, 0, 1)), false, past);
    expect(sum(shownRows(day), (d) => d.sessionCount)).toBe(0);
    // Named, so that a chart can tell a hidden day or hour from one without sessions.
    expect(day.hidden?.names).toEqual(['2001-01-02']);
    const hours = await trends.getOrgActivityHeatmap(
      new Date(Date.UTC(2001, 0, 1)),
      false,
      past.until,
    );
    expect(hours.hidden?.names).toEqual(['Tue 00:00']);
    await prisma.$executeRaw`DELETE FROM events WHERE session_id = ${old}::uuid`;
    await prisma.session.delete({ where: { sessionId: old } });
  });

  it('every other org aggregate runs for both kinds of reader', async () => {
    const until = new Date();
    for (const canView of [true, false]) {
      await Promise.all([
        getOrgOversight(since, canView),
        getOrgCostDuration(since, canView, { until }),
        getOrgReport(30, canView),
        getOrgReportAnalytics(30, canView),
        getOutcomesByFrictionBand(since, canView),
        org.getAgentTypeComparison(since, canView),
        org.getAnomalies(canView),
        org.getDailySkillVolume(since, canView),
        org.getDailyToolVolume(since, canView),
        org.getMcpServerDetails(since, canView),
        org.getMcpServerUsage(since, canView),
        org.getOrgEffectiveness(since, canView),
        org.getOrgFrictionTrend(since, canView),
        org.getOrgModelRoutingBreakdown(since, canView),
        org.getOrgSkillCostComparison('x', 'skill', since, canView),
        org.getOrgSkillDailyTrend('x', 'skill', since, canView),
        org.getOrgSkillSequences(since, canView),
        org.getOrgSubagentStats(since, canView),
        org.getRoutingSpendByTeam(since, new Map(), canView),
        org.getSessionFrequencyDistribution(since, canView),
        org.getSkillAdoptionFunnel(since, canView),
        org.getSkillRoi(since, canView),
        org.getSkillUsage(since, canView),
        org.getSpendForecast(since, since, canView),
        org.getTeamBenchmarks(since, canView, 1),
        org.getTeamModelGovernance(since, canView),
        org.getTeamSkillMatrix(since, canView),
        org.getToolCategoryBreakdown(since, canView),
        org.getWeeklyCostTrend(canView),
        quality.getDeprecationCandidates(people, since, canView),
        quality.getMcpFailureSplit(people, since, canView),
        quality.getSkillQuality(people, since, 25, canView),
        security.getCategoryExposure(since, canView),
        security.getEgressServers(since, canView),
        security.getLargeOutputEvents(since, canView),
        security.getRecentSecretExposures(since, canView),
        security.getRedactionExposure(since, canView),
        security.getRepoExposure(since, canView),
        trends.getOrgActivityHeatmap(since, canView, until, 'UTC', undefined),
        trends.getOrgConcurrency(since, canView, { until }),
      ]);
    }
  });

  it('friction bands of merged PRs name nobody and hide a one-developer band', async () => {
    // The PR's scored contributors are Ann (and Out, who does not share).
    const open = shownRows(await getOutcomesByFrictionBand(since, true));
    expect(open.find((b) => b.band === 'low')?.mergedPrs).toBeGreaterThanOrEqual(1);
    const held = shownRows(await getOutcomesByFrictionBand(since, false));
    expect(held.some((b) => b.band === 'low' && b.mergedPrs === 1)).toBe(false);
  });

  it('PR authors are named only to a reader who may see individuals', async () => {
    const login = `p0-${tag}`;
    const named = await getAgentPrProvenance(since, true);
    expect(named.rows.some((r) => r.authorLogin === login)).toBe(true);
    const anonymous = await getAgentPrProvenance(since, false);
    expect(anonymous.total).toBe(named.total);
    expect(JSON.stringify(anonymous)).not.toContain(login);
  });

  it('weekly merged PRs include the weeks without one', async () => {
    const weeks = await org.getPRWeeklyTrend(6, true);
    expect(weeks.length).toBeGreaterThanOrEqual(6);
    const gaps = weeks.slice(1).map((w, i) => w.week.getTime() - (weeks[i]?.week.getTime() ?? 0));
    expect(new Set(gaps)).toEqual(new Set([7 * 86_400_000]));
  });

  it('the repo filter matches what the repo list offers', async () => {
    const [repo] = await sessions.listDistinctRepos(ANN);
    expect(repo).toBe(`o-${tag}/big-${tag}`);
    for (const value of [repo as string, `big-${tag}`]) {
      const { total } = await sessions.listSessions(ANN, { page: 1, repo: value });
      expect(total).toBe(1);
    }
    const other = await sessions.listSessions(ANN, { page: 1, repo: `o-${tag}/big` });
    expect(other.total).toBe(0);
  });

  it('cache totals can be added up', async () => {
    const cache = await getUserCacheSummary(ANN, since);
    expect(cache.totalInputTokens + cache.totalCacheReadTokens).toBe(400n);
    // What the driver does with an uncast SUM, which is why the cast is there.
    const [raw] = await prisma.$queryRaw<{ n: unknown }[]>(
      Prisma.sql`SELECT SUM(total_input_tokens) AS n FROM interactive_sessions WHERE user_id = ${ANN}::uuid`,
    );
    expect(typeof raw?.n).not.toBe('bigint');
  });

  it('an open PR has no cost yet, a merged one has its full cost', async () => {
    const { items } = await getUserPRs(prisma, ANN);
    const seen = Object.fromEntries(items.map((p) => [p.state, [p.hasRollup, p.totalCostUsd]]));
    expect(seen).toEqual({ MERGED: [true, 6], OPEN: [false, 0] });
  });
});
