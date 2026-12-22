import { createClient, type PrismaClient, withInteractiveOnly } from '@ai-agents-observability/db';
import type { ModelPolicySnapshot } from '@ai-agents-observability/schemas';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { setQueriesDbForTesting } from '../src/db';
import * as org from '../src/org-queries';
import { getOrgOversight } from '../src/oversight-queries';
import { getOrgSearchCounts } from '../src/page-queries/org';
import * as roi from '../src/roi-queries';
import { getRepoExposure } from '../src/security-queries';
import { type Held, shownRows } from '../src/small-groups';
import * as quality from '../src/subject-quality-queries';
import { ALL_MODELS, getOrgTrends } from '../src/trend-queries';

const DATABASE_URL = process.env.DATABASE_URL;
const RUN_DB_TESTS = process.env.RUN_DB_TESTS === '1' && !!DATABASE_URL;

// Every table on a page that adds up to the same total is held back together, with the
// remainder nobody is named in: people in no team, sessions in no repo. The windows start
// in years no other row falls in, so "the org" is exactly these people.
describe.skipIf(!RUN_DB_TESTS)('a hidden group cannot be worked out (real Postgres)', () => {
  let prisma: PrismaClient;
  const tag = Math.random().toString(36).slice(2, 8);
  const id = (n: number) => `00000000-0000-4000-8000-0000b7cc${String(n).padStart(4, '0')}`;
  // Three in each team, NO_TEAM in none, BOTH in both.
  const TEAM_A = [1, 2, 3].map(id);
  const TEAM_B = [4, 5, 6].map(id);
  const [NO_TEAM, BOTH] = [id(7), id(8)] as [string, string];
  const people = [...TEAM_A, ...TEAM_B, NO_TEAM, BOTH];
  const teams = [id(21), id(22)];
  const [REPO_A, REPO_B, REPO_C] = [id(31), id(32), id(33)] as [string, string, string];
  const repos = [REPO_A, REPO_B, REPO_C];
  const year = (n: number) => new Date(Date.UTC(n, 0, 1));
  const MAIN = year(2098);
  let next = 100;

  type Call = { category?: string; exit?: number; server?: string; tool: string };
  type Session = {
    calls?: Call[];
    cost?: number;
    extra?: object;
    model?: string;
    repo?: string;
    skill?: string;
    start: Date;
    user: string;
  };
  async function session(o: Session) {
    const sessionId = id(next++);
    const ts = new Date(o.start.getTime() + 3_600_000);
    const model = o.model ?? `m-${tag}`;
    await prisma.session.create({
      data: {
        agentType: 'CLAUDE_CODE',
        cwd: '/tmp',
        endedAt: new Date(ts.getTime() + 60_000),
        lastEventAt: ts,
        primaryModel: model,
        repoId: o.repo ?? null,
        sessionId,
        startedAt: ts,
        status: 'COMPLETED',
        totalCostUsd: o.cost ?? 1,
        userId: o.user,
        ...o.extra,
      },
    });
    await prisma.$executeRaw`
      INSERT INTO events (event_id, session_id, user_id, ts, agent_type, event_type, turn_number,
        model, cost_usd, input_tokens, skill_name)
      VALUES (gen_random_uuid(), ${sessionId}::uuid, ${o.user}::uuid, ${ts}, 'CLAUDE_CODE',
        'Stop', 1, ${model}, ${o.cost ?? 1}, 10, NULL)`;
    if (o.skill) {
      await prisma.$executeRaw`
        INSERT INTO events (event_id, session_id, user_id, ts, agent_type, event_type, skill_name,
          tool_name, tool_use_id)
        VALUES (gen_random_uuid(), ${sessionId}::uuid, ${o.user}::uuid, ${ts}, 'CLAUDE_CODE',
          'PostToolUse', ${o.skill}, 'Skill', 'skill')`;
    }
    for (const [i, c] of (o.calls ?? []).entries()) {
      await prisma.$executeRaw`
        INSERT INTO events (event_id, session_id, user_id, ts, agent_type, event_type, turn_number,
          tool_name, tool_category, tool_use_id, tool_exit_status, mcp_server, mcp_tool,
          attributed_cost_usd)
        VALUES (gen_random_uuid(), ${sessionId}::uuid, ${o.user}::uuid, ${ts}, 'CLAUDE_CODE',
          'PostToolUse', 1, ${c.tool}, ${c.category ?? 'exec'}, ${`${c.tool}-${i}`},
          ${c.exit ?? 0}, ${c.server ?? null}, ${c.server ? c.tool : null}, 0.5)`;
    }
  }

  async function pullRequest(
    n: number,
    repoId: string,
    contributingUserIds: string[],
    totalCostUsd: number,
    extra: { failures?: number; reverted?: boolean; when?: Date } = {},
  ) {
    const when = extra.when ?? new Date(MAIN.getTime() + n * 1000);
    await prisma.pullRequest.create({
      data: {
        authorGithubLogin: `s0-${tag}`,
        githubId: BigInt(600_000_000 + n + Math.floor(Math.random() * 1e8)),
        mergedAt: when,
        openedAt: when,
        prNumber: n,
        repoId,
        revertedAt: extra.reverted ? when : null,
        state: 'MERGED',
      },
    });
    await prisma.pRRollup.create({
      data: {
        checkFailuresCount: extra.failures ?? 0,
        contributingSessionIds: [],
        contributingUserIds,
        prNumber: n,
        repoId,
        totalCostUsd,
      },
    });
  }

  async function cleanup(): Promise<void> {
    await prisma.$executeRaw`DELETE FROM events WHERE user_id = ANY(${people}::uuid[])`;
    await prisma.$executeRaw`DELETE FROM pr_rollups WHERE repo_id = ANY(${repos}::uuid[])`;
    await prisma.$executeRaw`DELETE FROM pull_requests WHERE repo_id = ANY(${repos}::uuid[])`;
    await prisma.session.deleteMany({ where: { userId: { in: people } } });
    await prisma.repo.deleteMany({ where: { id: { in: repos } } });
    await prisma.team.deleteMany({ where: { id: { in: teams } } });
    await prisma.user.deleteMany({ where: { id: { in: people } } });
  }

  beforeAll(async () => {
    prisma = createClient(DATABASE_URL as string);
    setQueriesDbForTesting(withInteractiveOnly(prisma), prisma);
    await cleanup();
    for (const [i, userId] of people.entries()) {
      await prisma.user.create({ data: { githubLogin: `s${i}-${tag}`, id: userId } });
    }
    for (const [i, members] of [
      [...TEAM_A, BOTH],
      [...TEAM_B, BOTH],
    ].entries()) {
      await prisma.team.create({
        data: {
          githubId: BigInt(500_000_000 + Math.floor(Math.random() * 1e8)),
          githubSlug: `t${i}-${tag}`,
          id: teams[i] as string,
          members: { create: members.map((userId) => ({ roleInTeam: 'MEMBER', userId })) },
          name: `t${i}-${tag}`,
        },
      });
    }
    for (const [i, repoId] of repos.entries()) {
      await prisma.repo.create({
        data: { githubName: `r${i}-${tag}`, githubOwner: `o-${tag}`, id: repoId },
      });
    }
    const start = MAIN;
    for (const [i, user] of [...TEAM_A, ...TEAM_B].entries()) {
      const inA = i < 3;
      for (let n = 0; n < 2; n++) {
        await session({
          calls: inA
            ? [{ tool: 'Bash' }, { category: 'fs_write', tool: 'Edit' }]
            : [{ category: 'mcp', server: 'shared', tool: 'find' }],
          extra: { mode: inA ? 'default' : null, shapeLabel: 'debugging' },
          repo: inA ? REPO_A : REPO_B,
          start,
          user,
          ...(inA && { skill: 'deploy' }),
        });
      }
    }
    await session({
      calls: [
        { category: 'fs_write', tool: 'Write' },
        { tool: 'Bash' },
        { category: 'mcp', server: 'private', tool: 'find' },
      ],
      cost: 7,
      extra: { mode: 'bypass', shapeLabel: `only-${tag}` },
      model: `own-${tag}`,
      skill: 'deploy',
      start,
      user: NO_TEAM,
    });
    // Three tools of one developer each: together about enough people, each alone not.
    for (const [i, category] of ['fs_read', 'fs_search'].entries()) {
      const user = TEAM_B[i] as string;
      await session({ calls: [{ category, tool: `own-${i}` }], repo: REPO_B, start, user });
    }
    await pullRequest(1, REPO_A, TEAM_A, 30);
    await pullRequest(2, REPO_B, TEAM_B, 40);
    await pullRequest(3, REPO_C, [NO_TEAM], 9, { failures: 2, reverted: true });
  }, 60_000);

  afterAll(async () => {
    await cleanup();
    await prisma.$disconnect();
  });

  const slugs = (rows: Held<{ teamSlug: string }>) => shownRows(rows).map((r) => r.teamSlug);
  const [A, B] = [`t0-${tag}`, `t1-${tag}`];

  // The policy that makes `m-<tag>` a model with a cheaper alternative for exec calls.
  const model = (tier: string, price: number) => ({
    cacheRead: price,
    cacheWrite: price,
    input: price,
    output: price,
    tier,
  });
  const policies = new Map([
    [
      'CLAUDE_CODE',
      {
        cheapCategories: ['exec', 'mcp'],
        models: { [`m-${tag}`]: model('premium', 9), small: model('cheap', 1) },
        routes: { [`m-${tag}`]: 'small' },
      } as unknown as ModelPolicySnapshot,
    ],
  ]);

  it.each([
    ['cost', (view: boolean, since: Date) => org.getCostByTeam(since, view)],
    ['forecast', (view: boolean, since: Date) => org.getTeamSpendForecast(since, view)],
    ['governance', (view: boolean, since: Date) => org.getTeamModelGovernance(since, view)],
  ])('teams by %s: neither the person without a team nor the one in two', async (_n, load) => {
    expect(slugs(await load(true, MAIN)).sort()).toEqual([A, B]);
    // Both teams on show: the org total minus them is NO_TEAM.
    const viewer = await load(false, MAIN);
    expect(slugs(viewer)).toEqual([B]);
    expect(viewer.hidden).toEqual({ count: 1, names: [A], others: { count: 1, names: [A] } });
    // Later, without NO_TEAM. Both teams on show would add up to the org total plus BOTH.
    const later = year(2099);
    for (const user of [...TEAM_A, ...TEAM_B, BOTH]) {
      await session({ start: later, user });
    }
    expect(slugs(await load(true, later)).sort()).toEqual([A, B]);
    expect(slugs(await load(false, later))).toEqual([B]);
    await prisma.$executeRaw`DELETE FROM events WHERE user_id = ANY(${people}::uuid[]) AND ts >= ${later}`;
    await prisma.session.deleteMany({
      where: { startedAt: { gte: later }, userId: { in: people } },
    });
  });

  it('team benchmarks hide the teams the cost table hides', async () => {
    expect(slugs((await org.getTeamBenchmarks(MAIN, true, 1)).teams).sort()).toEqual([A, B]);
    const viewer = await org.getTeamBenchmarks(MAIN, false, 1);
    expect(slugs(viewer.teams)).toEqual([B]);
    expect(viewer.teams.hidden?.names).toEqual([A]);
  });

  it('routing cost by team runs for both readers, and never lists the teamless', async () => {
    for (const view of [true, false]) {
      const rows = await org.getRoutingSpendByTeam(MAIN, policies, view);
      expect(slugs(rows)).not.toContain('');
    }
  });

  it('repos: work outside a repo is not the total minus the list', async () => {
    const names = async (view: boolean) =>
      shownRows(await org.getCostByRepo(MAIN, view)).map((r) => r.repoName);
    expect((await names(true)).sort()).toEqual([`r0-${tag}`, `r1-${tag}`]);
    expect(await names(false)).toEqual([`r1-${tag}`]);
    // The calls per category stand above this table.
    const exposed = await getRepoExposure(MAIN, true);
    expect(shownRows(exposed).map((r) => r.repoName)).toEqual([`o-${tag}/r0-${tag}`]);
    expect(shownRows(await getRepoExposure(MAIN, false))).toHaveLength(0);
  });

  it('tools and categories do not reveal a tool one developer used', async () => {
    const view = async (canView: boolean) => {
      const [tools, categories, servers] = await Promise.all([
        org.getToolStats(MAIN, canView, 100),
        org.getToolCategoryBreakdown(MAIN, canView),
        org.getMcpServerUsage(MAIN, canView),
      ]);
      return {
        categories: shownRows(categories).map((c) => c.category),
        servers: shownRows(servers).map((s) => s.mcpServer),
        tools: shownRows(tools).map((t) => t.toolName),
      };
    };
    const admin = await view(true);
    expect(admin.tools).toEqual(expect.arrayContaining(['Bash', 'Edit', 'Write', 'find']));
    expect(admin.categories).toEqual(expect.arrayContaining(['exec', 'fs_write', 'mcp']));
    const viewer = await view(false);
    expect(viewer.tools).not.toContain('Write');
    expect(viewer.servers).not.toContain('private');
    // `fs_write` is Edit plus Write.
    expect(viewer.tools.includes('Edit') && viewer.categories.includes('fs_write')).toBe(false);
    expect(viewer.tools.length).toBeGreaterThan(0);
    // The dashboard's list of tools is the same calls again.
    const top = shownRows(await org.getOrgTopTools(MAIN, false, 100)).map((t) => t.toolName);
    expect(top.filter((t) => !viewer.tools.includes(t))).toEqual([]);
  });

  it('skills: a team cell next to the skill total does not reveal the rest', async () => {
    const view = async (canView: boolean) => [
      shownRows(await org.getSkillUsage(MAIN, canView)).length,
      shownRows(await org.getTeamSkillMatrix(MAIN, canView)).length,
    ];
    expect(await view(true)).toEqual([1, 1]);
    // Four developers use it, three of them in team A.
    expect(await view(false)).toEqual([1, 0]);
  });

  it('MCP: the server list, its tools and the failure split hide the same server', async () => {
    const ids = await org.orgVisibleUserIds(MAIN);
    for (const canView of [true, false]) {
      const details = shownRows(await org.getMcpServerDetails(MAIN, canView));
      const split = shownRows(await quality.getMcpFailureSplit(ids, MAIN, canView));
      const scored = shownRows(await quality.getMcpQuality(ids, MAIN, 25, canView));
      const servers = [
        new Set(details.map((d) => d.mcpServer)),
        new Set(split.map((s) => s.mcpServer)),
        new Set(scored.map((s) => s.name)),
      ];
      for (const set of servers) {
        expect(set).toEqual(new Set(canView ? ['private', 'shared'] : []));
      }
    }
  });

  it('effectiveness: the side without the skill is hidden when it is one developer', async () => {
    // Everyone in team A used it; of their shape, only NO_TEAM did not.
    const start = year(2090);
    for (const user of TEAM_A) {
      await session({ extra: { shapeLabel: 'planning' }, skill: 'plan', start, user });
    }
    await session({
      cost: 5,
      extra: { frictionScore: 0.9, shapeLabel: 'planning' },
      start,
      user: NO_TEAM,
    });
    const ids = [...TEAM_A, NO_TEAM];
    const load = async (canView: boolean) =>
      shownRows(await quality.getSkillQuality(ids, start, 25, canView)).find(
        (r) => r.name === 'plan',
      );
    expect((await load(true))?.without).toMatchObject({ medianFriction: 0.9 });
    const viewer = await load(false);
    expect(viewer?.without).toBeNull();
    expect(viewer?.distinctUsers).toBe(3);
    if (viewer) {
      for (const c of quality.compareSubjectOutcomes(viewer)) {
        expect(c).toMatchObject({ measurable: false, pValue: null, rateWithout: null });
      }
    }
  });

  it('search counts: a shape of one developer is hidden, and so is what gives it away', async () => {
    const own = `only-${tag}`;
    const admin = await getOrgSearchCounts(true);
    expect(shownRows(admin.shapes)).toContainEqual({ count: 1, name: own });
    const viewer = await getOrgSearchCounts(false);
    expect(shownRows(viewer.shapes).map((s) => s.name)).not.toContain(own);
    expect(viewer.shapes.hidden?.names).toContain(own);
    expect(shownRows(viewer.agents).map((s) => s.name)).toContain('CLAUDE_CODE');
  });

  it('PR cost by repo, CI outcome and revert is hidden with its next smallest', async () => {
    const names = (rows: Held<{ repoName: string }>) => shownRows(rows).map((r) => r.repoName);
    const [r0, r1, r2] = [0, 1, 2].map((n) => `r${n}-${tag}`);
    for (const load of [roi.getRoiByRepo, org.getTopReposByPR]) {
      expect(names(await load(MAIN, true)).sort()).toEqual([r0, r1, r2]);
      const viewer = await load(MAIN, false);
      expect(names(viewer)).toEqual([r1]);
      expect(viewer.hidden?.count).toBe(2);
    }
    expect(await roi.getCiCostCorrelation(MAIN, true)).toEqual({
      cleanAvgCost: 35,
      cleanCount: 2,
      failedAvgCost: 9,
      failedCount: 1,
    });
    expect(await roi.getCiCostCorrelation(MAIN, false)).toEqual({
      cleanAvgCost: null,
      cleanCount: 2,
      failedAvgCost: null,
      failedCount: 1,
    });
    expect(await roi.getOrgRoiSummary(MAIN, true)).toMatchObject({ revertedSpendUsd: 9 });
    // The total stays: it is the cost of every PR, whoever worked on it.
    expect(await roi.getOrgRoiSummary(MAIN, false)).toMatchObject({
      revertedPrs: 1,
      revertedSpendShare: null,
      revertedSpendUsd: null,
      totalSpendUsd: 79,
    });
  });

  it('PR cost on one side only is the cost per PR beside it, and shown', async () => {
    // Before the other PRs: one developer's, merged clean, and no repo or outcome but its own.
    const start = year(2199);
    await pullRequest(5, REPO_C, [NO_TEAM], 12, { when: new Date(start.getTime() + 1000) });
    const { costPerMergedPr } = await roi.getOrgRoiSummary(start, false);
    expect(costPerMergedPr).toBe(12);
    expect(await roi.getCiCostCorrelation(start, false)).toMatchObject({
      cleanAvgCost: 12,
      failedAvgCost: 0,
      failedCount: 0,
    });
    expect(shownRows(await roi.getRoiByRepo(start, false))).toHaveLength(1);
    // Delivery counts by merge date, its totals by opening date: not the same figure.
    const delivery = await org.getTopReposByPR(start, false);
    expect([shownRows(delivery).length, delivery.hidden?.count]).toEqual([0, 1]);
    await prisma.$executeRaw`DELETE FROM pr_rollups WHERE repo_id = ${REPO_C}::uuid AND pr_number = 5`;
    await prisma.$executeRaw`DELETE FROM pull_requests WHERE repo_id = ${REPO_C}::uuid AND pr_number = 5`;
  });

  it('adoption counts only the members who share, and none is not 0%', async () => {
    const share = (userId: string, shareMetadataWithOrg: boolean) =>
      prisma.visibilityPolicy.upsert({
        create: { shareMetadataWithOrg, userId },
        update: { shareMetadataWithOrg },
        where: { userId },
      });
    const team = async (canView: boolean, slug: string) => {
      const rows = await org.getAdoptionByTeam(MAIN, canView);
      return shownRows(rows).find((t) => t.teamSlug === slug);
    };
    try {
      // Team A: 1, 2, 3 and BOTH, who never worked. One of the three stops sharing.
      expect(await team(true, A)).toMatchObject({ activeUsers: 3, sharingMembers: 4 });
      await share(TEAM_A[0] as string, false);
      expect(await team(true, A)).toMatchObject({
        activeUsers: 2,
        adoptionRate: 2 / 3,
        sharingMembers: 3,
      });
      for (const user of [...TEAM_A, BOTH]) {
        await share(user, false);
      }
      for (const canView of [true, false]) {
        expect(await team(canView, A)).toMatchObject({ adoptionRate: null, sharingMembers: 0 });
      }
      // "0 of 1" would be about that member.
      await share(BOTH, true);
      expect(await team(true, A)).toMatchObject({ activeUsers: 0, sharingMembers: 1 });
      expect(await team(false, A)).toBeUndefined();
    } finally {
      await prisma.visibilityPolicy.deleteMany({ where: { userId: { in: people } } });
    }
  });

  it('PRs per week keep their count and lose their cost', async () => {
    const now = new Date();
    await pullRequest(4, REPO_C, [NO_TEAM], 11, { when: new Date(now.getTime() - 60_000) });
    const latest = async (canView: boolean) => (await org.getPRWeeklyTrend(3, canView)).at(-1);
    expect((await latest(true))?.totalCostUsd).toBeGreaterThanOrEqual(11);
    const viewer = await latest(false);
    expect(viewer?.mergedPRs).toBeGreaterThanOrEqual(1);
    expect(viewer).toMatchObject({ avgCostUsd: null, totalCostUsd: null });
  });

  it('oversight: the share of low-oversight sessions does not reveal a hidden mode', async () => {
    const admin = await getOrgOversight(MAIN, true);
    expect(shownRows(admin.modeMix).map((m) => m.mode)).toContain('bypass');
    expect(admin.lowOversightShare).toBeCloseTo(1 / 15);
    const viewer = await getOrgOversight(MAIN, false);
    expect(viewer.modeMix.hidden?.names).toContain('bypass');
    expect(viewer.lowOversightShare).toBeNull();
  });

  it('oversight: the unread-approvals warning does not reveal a hidden mode', async () => {
    const start = year(2190);
    const extra = { mode: 'bypass', responseSampleCount: 1, toolCallCount: 1, totalResponseMs: 1n };
    for (let i = 0; i < 10; i++) {
      await session({ extra, start, user: NO_TEAM });
    }
    try {
      expect((await getOrgOversight(start, true)).rubberStamp).toBe(true);
      expect((await getOrgOversight(start, false)).rubberStamp).toBe(false);
    } finally {
      // Other tests read everything since an earlier date.
      await prisma.$executeRaw`DELETE FROM events WHERE user_id = ANY(${people}::uuid[]) AND ts >= ${start}`;
      await prisma.session.deleteMany({
        where: { startedAt: { gte: start }, userId: { in: people } },
      });
    }
  });

  it('trends: a day is not split by model for a viewer', async () => {
    const until = new Date(MAIN.getTime() + 86_400_000);
    const [day] = shownRows(await getOrgTrends(MAIN, false, { until }));
    expect(day?.costUsd).toBe(21);
    expect(day?.models).toEqual([
      { costUsd: 21, model: ALL_MODELS, sessionCount: day?.sessionCount },
    ]);
    const [open] = shownRows(await getOrgTrends(MAIN, true, { until }));
    expect(open?.models.map((m) => m.model)).toContain(`own-${tag}`);
  });

  it('a spike names no number unless both of its windows are about three developers', async () => {
    const now = Date.now();
    const day = (n: number) => new Date(now - n * 86_400_000 - 3_600_000);
    // One developer: a steady month, then three expensive days with every call failing.
    for (let n = 1; n <= 30; n++) {
      await session({ cost: n % 2 ? 1 : 1.2, start: day(n + 3), user: BOTH });
    }
    const calls = Array.from({ length: 60 }, () => ({ exit: 1, tool: 'Bash' }));
    for (const n of [1, 2, 3]) {
      await session({ calls, cost: 90, start: day(n), user: BOTH });
    }
    const kinds = async (canView: boolean) =>
      new Set((await org.getAnomalies(canView)).map((a) => a.kind));
    expect(await kinds(true)).toEqual(new Set(['spend_spike', 'error_spike', 'team_spend_spike']));
    expect(await kinds(false)).toEqual(new Set());
    // Three developers now, but the baseline is still one developer's daily cost.
    for (const user of TEAM_A) {
      await session({ cost: 40, start: day(1), user });
    }
    expect(await kinds(true)).toContain('team_spend_spike');
    const viewer = await kinds(false);
    expect(viewer.has('spend_spike')).toBe(false);
    expect(viewer.has('team_spend_spike')).toBe(false);
    expect(viewer.has('error_spike')).toBe(true);
  });
});
