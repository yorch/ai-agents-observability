import { createClient, type PrismaClient, withInteractiveOnly } from '@ai-agents-observability/db';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { setQueriesDbForTesting } from '../src/db';
import { getSpendActuals } from '../src/projection-queries';
import { getDefectAttributions } from '../src/quality-queries';
import { getJiraSpend } from '../src/roi-queries';
import { shownRows } from '../src/small-groups';

const DATABASE_URL = process.env.DATABASE_URL;
const RUN_DB_TESTS = process.env.RUN_DB_TESTS === '1' && !!DATABASE_URL;

// A ticket is often one developer's work. A reader who may only see aggregates must not get
// its spend, nor be able to work it out from the epic, the project or the other tickets.
describe.skipIf(!RUN_DB_TESTS)('spend per ticket, epic and project (real Postgres)', () => {
  let prisma: PrismaClient;
  const id = (n: number) => `00000000-0000-4000-8000-0000b7ee${String(n).padStart(4, '0')}`;
  const [ANN, BEN, CAT, DAN, EVE, OUT] = [1, 2, 3, 4, 5, 6].map(id) as [
    string,
    string,
    string,
    string,
    string,
    string,
  ];
  const people = [ANN, BEN, CAT, DAN, EVE, OUT];
  const REPO = id(20);
  // A window nothing else in the database falls in.
  const since = new Date('2090-01-01T00:00:00Z');
  const day = new Date('2090-01-05T00:00:00Z');
  const wide = { groupLimit: 100, ticketLimit: 100 };

  /** Every session costs $1. */
  const TICKETS: [key: string, epic: string | null, workers: string[]][] = [
    ['QA-1', 'QA-90', [ANN, BEN, CAT]],
    ['QA-2', 'QA-90', [ANN]],
    ['QA-3', 'QA-90', [ANN, BEN, CAT, DAN]],
    ['QA-4', null, [BEN, CAT, DAN, EVE]],
    ['QA-5', 'QA-91', [ANN, BEN, CAT, DAN, EVE]],
    ['QB-1', null, [EVE]],
    ['QC-1', null, [ANN, BEN, OUT]],
    ['QC-2', null, [CAT, DAN]],
  ];

  async function cleanup(): Promise<void> {
    await prisma.pRRollup.deleteMany({ where: { repoId: REPO } });
    await prisma.pullRequest.deleteMany({ where: { repoId: REPO } });
    await prisma.session.deleteMany({ where: { userId: { in: people } } });
    await prisma.repo.deleteMany({ where: { id: REPO } });
    await prisma.user.deleteMany({ where: { id: { in: people } } });
    await prisma.jiraIssueLink.deleteMany({ where: { sourceKey: { startsWith: 'QBUG-' } } });
    await prisma.jiraIssue.deleteMany({
      where: { projectKey: { in: ['QA', 'QB', 'QC', 'QBUG'] } },
    });
  }

  async function pullRequest(prNumber: number, jiraKey: string, cost: number, users: string[]) {
    await prisma.pullRequest.create({
      data: {
        authorGithubLogin: 'jira-0001',
        githubId: BigInt(610_000_000 + prNumber + Math.floor(Math.random() * 1e8)),
        jiraKey,
        mergedAt: day,
        openedAt: day,
        prNumber,
        repoId: REPO,
        state: 'MERGED',
      },
    });
    await prisma.pRRollup.create({
      data: { contributingUserIds: users, prNumber, repoId: REPO, totalCostUsd: cost },
    });
  }

  beforeAll(async () => {
    prisma = createClient(DATABASE_URL as string);
    setQueriesDbForTesting(withInteractiveOnly(prisma), prisma);
    await cleanup();
    for (const userId of people) {
      await prisma.user.create({
        data: {
          githubLogin: `jira-${userId.slice(-4)}`,
          id: userId,
          ...(userId === OUT
            ? { visibilityPolicy: { create: { shareMetadataWithOrg: false } } }
            : {}),
        },
      });
    }
    await prisma.repo.create({
      data: { githubName: 'jira-spend', githubOwner: 'jira-spend', id: REPO },
    });
    let n = 100;
    for (const [key, epicKey, workers] of TICKETS) {
      await prisma.jiraIssue.create({
        data: {
          epicKey,
          issueType: 'Story',
          key,
          projectKey: key.slice(0, 2),
          storyPoints: key === 'QB-1' ? 2 : null,
        },
      });
      for (const userId of workers) {
        await prisma.session.create({
          data: {
            agentType: 'CLAUDE_CODE',
            cwd: '/tmp',
            jiraKey: key,
            lastEventAt: day,
            sessionId: id(n++),
            startedAt: day,
            status: 'COMPLETED',
            totalCostUsd: 1,
            userId,
          },
        });
      }
    }
    // Five people worked on the ticket, one of them on its pull request.
    await pullRequest(1, 'QA-5', 7, [ANN]);
    await prisma.jiraIssue.create({
      data: { issueCreatedAt: day, issueType: 'Bug', key: 'QBUG-1', projectKey: 'QBUG' },
    });
    await prisma.jiraIssueLink.create({
      data: { linkType: 'Problem', sourceKey: 'QBUG-1', targetKey: 'QA-5' },
    });
  }, 60_000);

  afterAll(async () => {
    await cleanup();
    await prisma.$disconnect();
  });

  it('an admin sees every ticket, and the groups add up to them', async () => {
    const all = await getJiraSpend(since, true, wide);
    // An opted-out developer's session is not in it (QC-1).
    expect(
      Object.fromEntries(shownRows(all.tickets).map((t) => [t.jiraKey, t.sessionCostUsd])),
    ).toEqual({
      'QA-1': 3,
      'QA-2': 1,
      'QA-3': 4,
      'QA-4': 4,
      'QA-5': 5,
      'QB-1': 1,
      'QC-1': 2,
      'QC-2': 2,
    });
    expect(shownRows(all.projects)).toMatchObject([
      { mergedPrs: 1, projectKey: 'QA', sessionCostUsd: 17, ticketCount: 5 },
      { projectKey: 'QC', sessionCostUsd: 4 },
      { projectKey: 'QB', sessionCostUsd: 1 },
    ]);
    expect(shownRows(all.epics).map((e) => [e.epicKey, e.sessionCostUsd])).toEqual([
      ['QA-90', 8],
      ['QA-91', 5],
    ]);
    expect(all.storyPoints).toMatchObject({ costPerPoint: 0.5, ticketCount: 1 });
    expect([all.tickets, all.projects, all.epics].some((rows) => rows.hidden)).toBe(false);
  });

  it('a reader of totals gets no ticket or project of one or two developers', async () => {
    const held = await getJiraSpend(since, false, wide);
    const shown = shownRows(held.tickets).map((t) => t.jiraKey);
    for (const key of ['QA-2', 'QB-1', 'QC-1', 'QC-2']) {
      expect(shown).not.toContain(key);
    }
    // Five developers' sessions, but its PR spend is one developer's.
    expect(shown).not.toContain('QA-5');
    expect(shownRows(held.projects).map((p) => p.projectKey)).not.toContain('QB');
    expect(held.tickets.hidden).toEqual({ count: 8 - shown.length, names: [] });
    expect(held.projects.hidden?.count).toBeGreaterThanOrEqual(1);
    // The only estimated ticket is Eve's.
    expect(held.storyPoints).toBeNull();
  });

  it('what is left of a visible epic or project is never one or two developers', async () => {
    const held = await getJiraSpend(since, false, wide);
    expect(shownRows(held.projects).map((p) => p.projectKey)).toContain('QA');
    const shown = new Set(shownRows(held.tickets).map((t) => t.jiraKey));
    const workersOf = (rows: typeof TICKETS) => new Set(rows.flatMap(([, , w]) => w)).size;
    const groups = [
      ...shownRows(held.epics).map((e) => TICKETS.filter(([, epic]) => epic === e.epicKey)),
      ...shownRows(held.projects).map((p) =>
        TICKETS.filter(([key]) => key.startsWith(p.projectKey)),
      ),
    ];
    for (const group of groups) {
      expect([1, 2]).not.toContain(workersOf(group.filter(([key]) => !shown.has(key))));
    }
    // QA-90 is $8 in all: with both big tickets on show, the $1 left would be Ann's.
    expect(shown.has('QA-1') && shown.has('QA-3')).toBe(false);
  });

  it('a bug names the spend of its ticket only when enough people are behind it', async () => {
    expect(await getDefectAttributions(since, true)).toMatchObject([
      { bugKey: 'QBUG-1', originKey: 'QA-5', originSpendUsd: 7 },
    ]);
    const held = await getDefectAttributions(since, false);
    expect(held).toHaveLength(0);
    expect(held.hidden?.count).toBe(1);
  });

  it('the outcome of a forecast says how many people it is about', async () => {
    const actuals = await getSpendActuals(since, new Date('2091-01-01T00:00:00Z'));
    expect(actuals).toMatchObject({ actualValue: 22, developers: 5 });
  });
});
