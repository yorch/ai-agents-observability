import { createClient, type PrismaClient, withInteractiveOnly } from '@ai-agents-observability/db';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { setQueriesDbForTesting } from '../src/db';
import * as insights from '../src/insights-queries';
import * as me from '../src/me-queries';
import * as org from '../src/org-queries';
import { getGuardMetrics } from '../src/projection-queries';
import { getJiraSpend } from '../src/roi-queries';
import * as security from '../src/security-queries';
import { getSessionOutcome } from '../src/session-compare-queries';
import * as sessions from '../src/sessions-queries';
import { shownRows } from '../src/small-groups';
import * as quality from '../src/subject-quality-queries';
import * as team from '../src/team-queries';
import { getOrgConcurrency, getTeamConcurrency } from '../src/trend-queries';

const DATABASE_URL = process.env.DATABASE_URL;
const RUN_DB_TESTS = process.env.RUN_DB_TESTS === '1' && !!DATABASE_URL;

// What counts as "one tool call" is decided entirely in SQL, so a mock proves
// nothing here. Every completed call below is written the way production writes it:
// a PreToolUse and a PostToolUse row, both with the full tool block. Each surface
// must then report 1, not 2.
describe.skipIf(!RUN_DB_TESTS)('one tool call counts once (real Postgres)', () => {
  let prisma: PrismaClient;
  const tag = Math.random().toString(36).slice(2, 8);
  const id = (n: number) => `00000000-0000-4000-8000-0000d0a7a${String(n).padStart(3, '0')}`;
  const USER = id(1); // password login: no GitHub login
  const HIDDEN = id(2); // opted out of org sharing
  const CLAUDE = id(11);
  const CODEX = id(12);
  const HIDDEN_SESSION = id(13);
  const OLD = id(14);
  const SUBAGENTS = id(15);
  const TEAM = id(21);
  const REPO = id(31);
  const SERVER = `srv-${tag}`;
  const SKILL = `skill-${tag}`;
  const COMMAND = `cmd-${tag}`;
  const AGENT = `agent-${tag}`;
  const CODEX_TOOL = `codex-tool-${tag}`;
  const JIRA = `ZZ-${Math.floor(Math.random() * 1e6)}`;
  const start = new Date(Date.now() - 3 * 3_600_000);
  const at = (min: number) => new Date(start.getTime() + min * 60_000);
  const since = new Date(Date.now() - 86_400_000);
  const users = [USER];

  type Ev = Partial<{
    type: string;
    session: string;
    agent: string;
    tool: string | null;
    category: string;
    useId: string | null;
    exit: number | null;
    server: string;
    skill: string;
    slash: string;
    subagent: string;
    min: number;
  }>;
  async function event(e: Ev): Promise<void> {
    await prisma.$executeRaw`
      INSERT INTO events (event_id, session_id, user_id, ts, agent_type, event_type, turn_number,
        tool_name, tool_category, tool_use_id, tool_exit_status, mcp_server, mcp_tool,
        skill_name, slash_command, subagent_type)
      VALUES (gen_random_uuid(), ${e.session ?? CLAUDE}::uuid, ${USER}::uuid, ${at(e.min ?? 1)},
        ${e.agent ?? 'CLAUDE_CODE'}, ${e.type ?? 'PostToolUse'}, 1,
        ${e.tool ?? null}, ${e.category ?? null}, ${e.useId ?? null}, ${e.exit ?? null},
        ${e.server ?? null}, ${e.server ? 'run' : null},
        ${e.skill ?? null}, ${e.slash ?? null}, ${e.subagent ?? null})`;
  }
  /** Both rows of a completed call. */
  async function call(e: Ev): Promise<void> {
    await event({ ...e, exit: null, type: 'PreToolUse' });
    await event({ ...e, min: (e.min ?? 1) + 1 });
  }

  async function cleanup(): Promise<void> {
    const ids = [USER, HIDDEN];
    await prisma.$executeRaw`DELETE FROM events WHERE user_id = ANY(${ids}::uuid[])`;
    await prisma.$executeRaw`DELETE FROM session_pr_links WHERE repo_id = ${REPO}::uuid`;
    await prisma.$executeRaw`DELETE FROM pull_requests WHERE repo_id = ${REPO}::uuid`;
    await prisma.session.deleteMany({ where: { userId: { in: ids } } });
    await prisma.repo.deleteMany({ where: { id: REPO } });
    await prisma.team.deleteMany({ where: { id: TEAM } });
    await prisma.user.deleteMany({ where: { id: { in: ids } } });
  }

  beforeAll(async () => {
    prisma = createClient(DATABASE_URL as string);
    setQueriesDbForTesting(withInteractiveOnly(prisma), prisma);
    await cleanup();
    await prisma.user.create({ data: { displayName: `Pat ${tag}`, id: USER } });
    await prisma.user.create({
      data: {
        displayName: `Hidden ${tag}`,
        id: HIDDEN,
        visibilityPolicy: { create: { shareMetadataWithOrg: false } },
      },
    });
    await prisma.team.create({
      data: {
        githubId: BigInt(900_000_000 + Math.floor(Math.random() * 1e8)),
        githubSlug: `t-${tag}`,
        id: TEAM,
        members: { create: { roleInTeam: 'MEMBER', userId: USER } },
        name: `T ${tag}`,
      },
    });
    await prisma.repo.create({
      data: { githubName: `r-${tag}`, githubOwner: `o-${tag}`, id: REPO },
    });
    const session = (sessionId: string, userId: string, extra: object) =>
      prisma.session.create({
        data: {
          agentType: 'CLAUDE_CODE',
          cwd: '/tmp',
          endedAt: at(60),
          jiraKey: JIRA,
          lastEventAt: at(60),
          sessionId,
          startedAt: start,
          status: 'COMPLETED',
          totalCostUsd: 1,
          userId,
          ...extra,
        },
      });
    await session(CLAUDE, USER, { repoId: REPO, shapeLabel: 'debugging' });
    await session(CODEX, USER, { agentType: 'CODEX' });
    await session(OLD, USER, {
      endedAt: new Date(Date.UTC(2001, 0, 6)),
      jiraKey: null,
      lastEventAt: new Date(Date.UTC(2001, 0, 6)),
      startedAt: new Date(Date.UTC(2001, 0, 2)),
      toolCallCount: 10,
    });
    await session(HIDDEN_SESSION, HIDDEN, { totalCostUsd: 100 });

    const mcp = { category: 'mcp', server: SERVER, tool: `mcp__${SERVER}__run` };
    await call({ ...mcp, exit: 0, useId: 'm1' });
    // Failed before failures were captured: only the first half exists.
    await event({ ...mcp, type: 'PreToolUse', useId: 'm2' });
    // Failed and captured.
    await call({ ...mcp, exit: 1, useId: 'm3' });
    // No status on either half: unknown, not a success.
    await call({ ...mcp, exit: null, useId: 'm4' });

    await call({
      category: 'skill',
      exit: 0,
      min: 5,
      skill: SKILL,
      slash: SKILL,
      tool: 'Skill',
      useId: 's1',
    });
    await event({ min: 7, slash: COMMAND, type: 'UserPromptSubmit' });
    await call({
      category: 'task',
      exit: 0,
      min: 8,
      subagent: AGENT,
      tool: `Agent-${tag}`,
      useId: 'a1',
    });
    // An agent that sends no per-call id: the PostToolUse row is the call.
    await call({ agent: 'CODEX', category: 'exec', session: CODEX, tool: CODEX_TOOL });
  }, 60_000);

  afterAll(async () => {
    await cleanup();
    await prisma.$disconnect();
  });

  it('MCP servers: me, team, org and security agree', async () => {
    const expected = { callCount: 4, errorCount: 1, knownCount: 2 };
    const mine = (await insights.getMcpUsage(USER, since)).filter((r) => r.mcpServer === SERVER);
    expect(mine).toMatchObject([expected]);
    const forTeam = await team.getTeamMcpDetails(users, since);
    expect(forTeam.filter((r) => r.mcpServer === SERVER)).toMatchObject([expected]);
    const forOrg = shownRows(await org.getMcpServerDetails(since, true));
    expect(forOrg.filter((r) => r.mcpServer === SERVER)).toMatchObject([expected]);
    const usage = shownRows(await org.getMcpServerUsage(since, true));
    expect(usage.filter((r) => r.mcpServer === SERVER)).toMatchObject([{ callCount: 4 }]);
    const egress = shownRows(await security.getEgressServers(since, true));
    expect(egress.find((r) => r.server === SERVER)).toMatchObject({ totalCalls: 4 });
    const split = await quality.getMcpFailureSplit(users, since);
    expect(split).toMatchObject([{ calls: 4, knownCalls: 2, toolErrors: 0, unavailable: 1 }]);
    expect(await quality.getMcpQuality(users, since)).toMatchObject([
      { downstreamCalls: 6, downstreamErrors: 1, downstreamKnown: 4, invocations: 4 },
    ]);
  });

  it('the session timeline marks the call that failed, and only that one', async () => {
    const events = await sessions.getSessionEvents(USER, CLAUDE);
    expect(events.filter((e) => e.toolFailed)).toMatchObject([
      { eventType: 'PostToolUse', mcpServer: SERVER },
    ]);
  });

  it('skills: me, team and org agree, and a typed command counts once', async () => {
    const mine = await insights.getSkillUsage(USER, since);
    expect(mine.find((r) => r.skillName === SKILL)).toMatchObject({ useCount: 1 });
    const trend = await insights.getSkillTrend(USER, since);
    expect(trend.filter((r) => r.skillName === SKILL)).toMatchObject([{ useCount: 1 }]);
    const slash = await insights.getSlashCommands(USER, since);
    expect(slash.find((r) => r.command === COMMAND)).toMatchObject({ useCount: 1 });
    for (const rows of [
      shownRows(await org.getSkillUsage(since, true)),
      await team.getTeamSkillUsage(users, since),
    ]) {
      expect(rows.find((r) => r.name === SKILL)).toMatchObject({ callCount: 1 });
      expect(rows.find((r) => r.name === COMMAND)).toMatchObject({ callCount: 1 });
    }
    const matrix = shownRows(await org.getTeamSkillMatrix(since, true));
    expect(matrix.find((r) => r.name === SKILL)).toMatchObject({ callCount: 1 });
    expect(await sessions.getSessionSkills(USER, CLAUDE)).toMatchObject([
      { skillName: SKILL, useCount: 1 },
    ]);
    const daily = await team.getTeamDailySkillVolume(users, since);
    expect(daily.reduce((n, r) => n + r.invocationCount, 0)).toBe(2);
  });

  it('subagents: me, team and org agree', async () => {
    const mine = await insights.getSubagentUsage(USER, since);
    expect(mine).toMatchObject([{ subagentType: AGENT, useCount: 1 }]);
    for (const rows of [
      shownRows(await org.getOrgSubagentStats(since, true)),
      await team.getTeamSubagentStats(users, since),
    ]) {
      expect(rows.find((r) => r.subagentType === AGENT)).toMatchObject({ spawnCount: 1 });
    }
  });

  it('tools: an id-less agent is not doubled, and its outcome is unknown', async () => {
    const perf = await insights.getToolPerf(USER, since);
    expect(perf.find((r) => r.toolName === CODEX_TOOL)).toMatchObject({
      callCount: 1,
      errorCount: 0,
      knownCount: 0,
    });
    const top = await me.getTopTools(USER, since, 10);
    expect(top.reduce((n, r) => n + r.callCount, 0)).toBe(7);
    const { tools } = await sessions.getSessionToolBreakdown(USER, CLAUDE);
    expect(tools.reduce((n, r) => n + r.callCount, 0)).toBe(6);
    const visuals = await sessions.getSessionVisuals(USER, CLAUDE);
    expect(visuals).toMatchObject([{ subagentCalls: 1, toolCalls: 6, toolErrors: 1 }]);
    const [turn] = visuals;
    // Ended calls plus the ones nobody reported on: a call without a result is no success.
    const ended = await sessions.getSessionToolBreakdown(USER, CLAUDE);
    const known = ended.tools.reduce((n, r) => n + r.knownCount, 0);
    expect(turn?.toolUnknown).toBe(6 - known - (turn?.toolDenies ?? 0));
    expect(turn?.toolUnknown).toBeGreaterThan(0);
    const categories = await team.getTeamToolCategoryBreakdown(users, since);
    // The tools surfaces leave subagent spawns to their own table.
    expect(categories.reduce((n, r) => n + r.callCount, 0)).toBe(6);
    const orgTools = shownRows(await org.getToolStats(since, true, 10_000));
    expect(orgTools.find((r) => r.toolName === CODEX_TOOL)).toMatchObject({ callCount: 1 });
  });

  it('session visuals keep turn-less usage apart by model, and mark the subagents', async () => {
    const turn = (n: number | null, model: string, cost: number, agentId: string | null) =>
      prisma.$executeRaw`
        INSERT INTO events (event_id, session_id, user_id, ts, agent_type, event_type,
          turn_number, model, input_tokens, cost_usd, metadata)
        VALUES (gen_random_uuid(), ${SUBAGENTS}::uuid, ${USER}::uuid, ${at(1)}, 'CLAUDE_CODE',
          'Stop', ${n}, ${model}, 10, ${cost},
          CASE WHEN ${agentId}::text IS NULL THEN '{}'::jsonb
               ELSE jsonb_build_object('agent_id', ${agentId}::text) END)`;
    await turn(1, 'opus', 5, null);
    await turn(null, 'haiku', 1, 'a1');
    await turn(null, 'haiku', 1, 'a2');
    await turn(null, 'sonnet', 3, 'a3');
    await prisma.$executeRaw`
      INSERT INTO events (event_id, session_id, user_id, ts, agent_type, event_type, tool_name,
        tool_use_id, metadata)
      VALUES (gen_random_uuid(), ${SUBAGENTS}::uuid, ${USER}::uuid, ${at(1)}, 'CLAUDE_CODE',
        'PostToolUse', 'Read', 'r1', '{"agent_id":"a1"}')`;
    const points = await sessions.getSessionVisuals(USER, SUBAGENTS);
    const read = points.map((p) => [p.turn, p.subagent, p.model, p.costUsd, p.toolCalls]);
    expect(read).toEqual([
      [0, false, null, 0, 1],
      [1, false, 'opus', 5, 0],
      [0, true, 'haiku', 2, 0],
      [0, true, 'sonnet', 3, 0],
    ]);
  });

  it('a password-login user appears in the skill top users', async () => {
    const forTeam = await team.getTeamSkillTopUsers(users, SKILL, 'skill', since);
    const forOrg = await org.getOrgSkillTopUsers(SKILL, 'skill', since);
    for (const rows of [forTeam, forOrg]) {
      expect(rows).toMatchObject([
        { displayName: `Pat ${tag}`, githubLogin: null, invocationCount: 1, sessionCount: 1 },
      ]);
    }
  });

  it('ticket spend leaves out a developer who opted out of org sharing', async () => {
    const { tickets } = await getJiraSpend(since, true, { ticketLimit: 10_000 });
    expect(shownRows(tickets).find((r) => r.jiraKey === JIRA)).toMatchObject({
      sessionCostUsd: 2,
      sessionCount: 2,
    });
  });

  it('org error rates divide by calls with a known outcome', async () => {
    // A window no other row in the database falls in.
    const day = (n: number) => new Date(Date.UTC(2001, 0, n));
    const past = async (n: number, exit: number | null) => {
      const min = (day(n).getTime() - start.getTime()) / 60_000 + 60;
      await call({ exit, min, session: OLD, tool: 'Bash', useId: `old-${n}` });
    };
    await past(2, null);
    expect((await getGuardMetrics(day(1), day(3))).toolErrorRate).toBeNull();
    await past(4, 0);
    await past(5, 1);
    expect((await getGuardMetrics(day(1), day(6))).toolErrorRate).toBeCloseTo(0.5);
  });

  it('concurrency counts a session already running when the window opens', async () => {
    const window = { until: at(45) };
    const points = await getTeamConcurrency(users, at(30), window);
    expect(points.at(-1)).toMatchObject({ peakConcurrent: 2, sessionCount: 2 });
    const orgPoints = shownRows(await getOrgConcurrency(at(30), true, window));
    expect(orgPoints.at(-1)?.sessionCount).toBeGreaterThanOrEqual(2);
    // A window that ended before now stops there.
    const past = { until: new Date(since.getTime() + 60_000) };
    const early = await getTeamConcurrency(users, new Date(since.getTime() - 86_400_000), past);
    expect(early).toHaveLength(2);
  });

  it('search by tool finds a call that only has its first half', async () => {
    const result = await org.searchSessions({ toolName: `mcp__${SERVER}__run` }, true);
    expect(result).toMatchObject({ total: 1 });
    expect(result.results.map((r) => r.sessionId)).toEqual([CLAUDE]);
  });

  it('compare uses the PR the session is on, not the last one linked', async () => {
    const githubId = 900_000_000 + Math.floor(Math.random() * 1e8);
    for (const [number, state] of [
      [1, 'MERGED'],
      [2, 'CLOSED'],
    ] as const) {
      await prisma.$executeRaw`
        INSERT INTO pull_requests (repo_id, pr_number, github_id, author_github_login, state)
        VALUES (${REPO}::uuid, ${number}, ${githubId + number}, 'someone', ${state}::"PRState")`;
      await prisma.$executeRaw`
        INSERT INTO session_pr_links (session_id, repo_id, pr_number, link_source, linked_at)
        SELECT ${CLAUDE}::uuid, ${REPO}::uuid, ${number},
               (enum_range(NULL::"LinkSource"))[1], ${at(number)}`;
    }
    await prisma.session.update({ data: { prNumber: 1 }, where: { sessionId: CLAUDE } });
    expect(await getSessionOutcome(prisma, CLAUDE)).toMatchObject({
      prNumber: 1,
      prState: 'MERGED',
    });
  });
});
