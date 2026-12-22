// The PR loop against a real Postgres: ordering, identity and rollups all depend
// on what the SQL does, which a fake cannot show. Deletes the rows it creates, so
// point it at a disposable database:
//
//   RUN_DB_TESTS=1 DATABASE_URL=postgresql://... bunx vitest run test/pr-loop.db.test.ts
import { createHmac, randomInt, randomUUID } from 'node:crypto';
import { createClient, findRepoByName, type PrismaClient } from '@ai-agents-observability/db';
import pino from 'pino';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { createApp } from '../src/app';
import type { Config } from '../src/config';
import { handleCheckRun } from '../src/handlers/check-run';
import { handlePullRequest } from '../src/handlers/pull-request';
import { handlePush } from '../src/handlers/push';
import { refreshPRRollups } from '../src/jobs/refresh-pr-rollups';
import { resolveRepo } from '../src/lib/resolve-repo';

const DATABASE_URL = process.env.DATABASE_URL;
const RUN_DB_TESTS = process.env.RUN_DB_TESTS === '1' && !!DATABASE_URL;

const SECRET = 'test-webhook-secret';
const logger = pino({ level: 'silent' });
const config = {
  commit_link_grace_hours: 24,
  git_sha: 'test',
  github_app_id: 1,
  github_app_private_key_b64: '',
  github_app_webhook_secret: SECRET,
  github_host: 'https://github.com',
  jira_project_keys: [],
  pr_link_lookback_days: 7,
} as unknown as Config;

const HOUR = 3_600_000;
const at = (hours: number) => new Date(Date.UTC(2026, 0, 10) + hours * HOUR).toISOString();

describe.skipIf(!RUN_DB_TESTS)('PR loop (real Postgres)', () => {
  let db: PrismaClient;
  let owner: string;
  let repoGithubId: number;
  let userId: string;
  let login: string;
  const owners: string[] = [];
  const users: string[] = [];
  const deliveries: string[] = [];

  beforeAll(() => {
    db = createClient(DATABASE_URL as string);
  });

  beforeEach(async () => {
    const tag = randomUUID().slice(0, 8);
    owner = `acme-${tag}`;
    owners.push(owner);
    repoGithubId = randomInt(1, 2 ** 40);
    login = `bob-${tag}`;
    userId = (await db.user.create({ data: { githubLogin: login } })).id;
    users.push(userId);
  });

  afterAll(async () => {
    await db.webhookDelivery.deleteMany({ where: { deliveryId: { in: deliveries } } });
    await db.session.deleteMany({ where: { userId: { in: users } } });
    await db.repo.deleteMany({
      where: { githubOwner: { in: owners.flatMap((o) => [o, o.toUpperCase()]) } },
    });
    await db.user.deleteMany({ where: { id: { in: users } } });
    await db.$disconnect();
  });

  const repository = (name = 'widget', id = repoGithubId) => ({
    default_branch: 'main',
    full_name: `${owner}/${name}`,
    id,
  });

  const prIds = new Map<string, number>();
  const prId = (n: number) => {
    const key = `${owner}#${n}`;
    prIds.set(key, prIds.get(key) ?? randomInt(1, 2 ** 40));
    return prIds.get(key);
  };

  const pull = (number: number, over: object = {}) => ({
    additions: 1,
    base: { ref: 'main' },
    body: null,
    changed_files: 1,
    closed_at: null,
    created_at: at(0),
    deletions: 1,
    draft: false,
    head: { ref: 'feat/x', repo: { id: repoGithubId } },
    html_url: 'x',
    id: prId(number),
    labels: [],
    merged: false,
    merged_at: null,
    number,
    requested_reviewers: [],
    state: 'open',
    title: 'Add x',
    updated_at: at(1),
    user: { login },
    ...over,
  });
  const merged = (hour = 2) => ({
    closed_at: at(hour),
    merged: true,
    merged_at: at(hour),
    state: 'closed',
    updated_at: at(hour),
  });
  const closed = (hour = 2) => ({ closed_at: at(hour), state: 'closed', updated_at: at(hour) });

  const event = (action: string, pr: object, repo = repository()) =>
    handlePullRequest(
      { action, installation: null, pull_request: pr, repository: repo } as never,
      db,
      config,
      logger,
    );

  const check = (id: number, status: string, conclusion: string | null, prNumber = 1) =>
    handleCheckRun(
      {
        check_run: {
          completed_at: conclusion ? at(1) : null,
          conclusion,
          id,
          name: 'ci',
          pull_requests: [{ number: prNumber }],
          started_at: at(0),
          status,
        },
        repository: repository(),
      },
      db,
      logger,
    );

  const getPr = (prNumber: number) =>
    db.pullRequest.findFirstOrThrow({
      include: { rollup: true },
      where: { prNumber, repo: { githubId: BigInt(repoGithubId) } },
    });

  const session = async (repoId: string, over: object = {}) => {
    const sessionId = randomUUID();
    await db.session.create({
      data: {
        gitBranch: 'feat/x',
        githubLogin: login,
        lastEventAt: at(1),
        repoId,
        sessionId,
        startedAt: at(0),
        status: 'ACTIVE',
        totalCostUsd: 1,
        userId,
        ...over,
      },
    });
    return sessionId;
  };

  describe('state and metadata', () => {
    it('keeps a merged PR merged when an older delivery arrives late', async () => {
      await event('closed', pull(1, merged()));
      await event('synchronize', pull(1, { title: 'old title' }));
      await event('opened', pull(1));

      const pr = await getPr(1);
      expect(pr).toMatchObject({ state: 'MERGED', title: 'Add x' });
      expect(pr.mergedAt?.toISOString()).toBe(at(2));
    });

    it('keeps it merged when both deliveries are processed at once', async () => {
      for (let n = 1; n <= 15; n++) {
        await event('opened', pull(n));
        await Promise.all([
          event('synchronize', pull(n)),
          event('closed', pull(n, merged())),
          event('edited', pull(n)),
        ]);
        expect((await getPr(n)).state).toBe('MERGED');
      }
    });

    it('keeps a closed PR closed for an older push, and reopens it when reopened', async () => {
      await event('opened', pull(1));
      await event('closed', pull(1, closed(2)));
      await event('synchronize', pull(1, { updated_at: at(1) }));
      expect((await getPr(1)).state).toBe('CLOSED');

      await event('reopened', pull(1, { updated_at: at(3) }));
      expect(await getPr(1)).toMatchObject({ closedAt: null, state: 'OPEN' });
    });

    it('applies draft, title, base, label and reviewer changes', async () => {
      await event('opened', pull(1, { draft: true }));
      expect((await getPr(1)).isDraft).toBe(true);

      await event('ready_for_review', pull(1));
      expect((await getPr(1)).isDraft).toBe(false);

      await event('converted_to_draft', pull(1, { draft: true }));
      expect((await getPr(1)).isDraft).toBe(true);

      await event('edited', pull(1, { base: { ref: 'release' }, title: 'OBS-9 new' }));
      expect(await getPr(1)).toMatchObject({
        baseBranch: 'release',
        jiraKey: 'OBS-9',
        title: 'OBS-9 new',
      });

      await event('review_requested', pull(1, { requested_reviewers: [{ login: 'rev' }] }));
      await event('labeled', pull(1, { labels: [{ name: 'bug' }] }));
      expect((await getPr(1)).labels).toEqual(['bug']);
    });

    it('edits a merged PR without changing its state', async () => {
      await event('closed', pull(1, merged()));
      await event('edited', pull(1, { ...merged(), title: 'Better', updated_at: at(9) }));
      expect(await getPr(1)).toMatchObject({ state: 'MERGED', title: 'Better' });
    });

    it('records a revert at its merge time', async () => {
      await event('closed', pull(1, merged()));
      await event(
        'closed',
        pull(2, { ...merged(5), body: `Reverts ${owner}/widget#1`, title: 'Revert "Add x"' }),
      );

      expect((await getPr(1)).revertedAt?.toISOString()).toBe(at(5));
      expect((await getPr(2)).revertOfPrNumber).toBe(1);
    });
  });

  describe('session linking', () => {
    it('links by branch within the repo, not for forks or the default branch', async () => {
      await event('opened', pull(1));
      const { repoId } = await getPr(1);
      await session(repoId);
      await session(repoId, { gitBranch: 'main' });

      await event('opened', pull(2, { head: { ref: 'main', repo: { id: 1 } } }));
      await event('opened', pull(3, { head: { ref: 'feat/x', repo: null } }));
      await event('opened', pull(4, { head: { ref: 'main', repo: { id: repoGithubId } } }));
      expect(await db.sessionPRLink.count({ where: { repoId } })).toBe(0);

      await event('reopened', pull(1));
      expect(await db.sessionPRLink.count({ where: { prNumber: 1, repoId } })).toBe(1);
    });
  });

  describe('rollups', () => {
    it('counts the CI failures from before the merge', async () => {
      await event('opened', pull(1));
      await check(1, 'completed', 'failure');
      await check(2, 'completed', 'timed_out');
      await check(3, 'completed', 'success');
      await check(4, 'completed', 'cancelled');
      await event('closed', pull(1, merged()));

      expect((await getPr(1)).rollup?.checkFailuresCount).toBe(2);
    });

    it('does not lose a conclusion to a late in_progress delivery', async () => {
      await event('opened', pull(1));
      await check(1, 'in_progress', null);
      await check(1, 'completed', 'failure');
      await check(1, 'in_progress', null);

      expect(
        await db.pRCheckRun.findFirst({
          where: { pullRequest: { repo: { githubId: BigInt(repoGithubId) } } },
        }),
      ).toMatchObject({
        conclusion: 'failure',
        status: 'completed',
      });
    });

    it('catches up with a session that goes on after the merge, then stops writing', async () => {
      const now = Date.now();
      const justMerged = {
        ...merged(),
        closed_at: new Date(now).toISOString(),
        merged_at: new Date(now).toISOString(),
      };
      await event('opened', pull(1));
      const { repoId } = await getPr(1);
      const id = await session(repoId);
      await event('closed', pull(1, justMerged));
      expect(Number((await getPr(1)).rollup?.totalCostUsd)).toBe(1);

      await db.session.update({
        data: { endedAt: at(3), toolCallCount: 4, totalCostUsd: 2.5, totalInputTokens: 10n },
        where: { sessionId: id },
      });
      await refreshPRRollups(db, logger);
      const after = (await getPr(1)).rollup;
      expect(Number(after?.totalCostUsd)).toBe(2.5);
      expect(after).toMatchObject({
        totalActiveSeconds: 3 * 3600,
        totalInputTokens: 10n,
        totalToolCalls: 4,
      });

      // A link ingest adds after the merge.
      const late = await session(repoId, { gitBranch: 'other' });
      await db.sessionPRLink.create({
        data: { linkSource: 'SESSION_START', prNumber: 1, repoId, sessionId: late },
      });
      await refreshPRRollups(db, logger);
      const settled = (await getPr(1)).rollup;
      expect(settled?.contributingSessionIds).toHaveLength(2);

      await refreshPRRollups(db, logger, { all: true });
      expect((await getPr(1)).rollup?.computedAt).toEqual(settled?.computedAt);
    });

    it('repairs an old rollup only on the full pass', async () => {
      await event('opened', pull(1));
      await check(1, 'completed', 'failure');
      await event('closed', pull(1, merged())); // merged long ago
      const { repoId } = await getPr(1);
      await db.pRRollup.updateMany({ data: { checkFailuresCount: 0 }, where: { repoId } });

      await refreshPRRollups(db, logger);
      expect((await getPr(1)).rollup?.checkFailuresCount).toBe(0);
      await refreshPRRollups(db, logger, { all: true });
      expect((await getPr(1)).rollup?.checkFailuresCount).toBe(1);
    });
  });

  describe('repository identity', () => {
    it('follows a rename and merges the row ingest made under the new name', async () => {
      await event('opened', pull(1), repository('old'));
      const { repoId } = await getPr(1);
      const byIngest = await db.repo.create({ data: { githubName: 'new', githubOwner: owner } });
      const id = await session(byIngest.id);
      await db.sessionCommitLink.create({
        data: { commitSha: 'abc', repoId: byIngest.id, sessionId: id },
      });

      await event('opened', pull(2), repository('new'));

      expect((await getPr(2)).repoId).toBe(repoId);
      const rows = await db.repo.findMany({ where: { githubOwner: owner } });
      expect(rows).toMatchObject([{ githubName: 'new', id: repoId }]);
      // The session moved, so the PR found it by branch.
      expect(await db.sessionPRLink.count({ where: { prNumber: 2, repoId, sessionId: id } })).toBe(
        1,
      );
      expect(await db.sessionCommitLink.count({ where: { repoId } })).toBe(1);
    });

    it('adopts a row whose name differs in case, and takes the spelling of GitHub', async () => {
      const byIngest = await db.repo.create({
        data: { githubName: 'Widget', githubOwner: owner.toUpperCase() },
      });
      const id = await session(byIngest.id);

      await event('opened', pull(1));

      expect((await getPr(1)).repoId).toBe(byIngest.id);
      expect(await db.sessionPRLink.count({ where: { sessionId: id } })).toBe(1);
      expect(await db.repo.findUnique({ where: { id: byIngest.id } })).toMatchObject({
        githubName: 'widget',
        githubOwner: owner,
      });
    });

    it('does not take `_` for a wildcard', async () => {
      const other = await db.repo.create({ data: { githubName: 'my-repo', githubOwner: owner } });

      expect(await findRepoByName(db, owner, 'my_repo')).toBeNull();
      await resolveRepo(db, repository('my_repo'), { create: true });
      expect(await db.repo.findUnique({ where: { id: other.id } })).toMatchObject({
        githubId: null,
        githubName: 'my-repo',
      });
    });

    it('finds the confirmed row by name whatever the case', async () => {
      const repo = await resolveRepo(db, repository(), { create: true });
      await db.repo.create({ data: { githubName: 'WIDGET', githubOwner: owner } });
      expect((await findRepoByName(db, owner, 'WIDGET'))?.id).toBe(repo?.id);
    });

    it('keeps two repositories apart when one takes over the name of the other', async () => {
      await event('opened', pull(1), repository('app'));
      const first = await getPr(1);

      const second = await resolveRepo(db, repository('app', repoGithubId + 1), { create: true });
      expect(second?.id).not.toBe(first.repoId);

      // The next event of the first repository restores its real name.
      await event('edited', pull(1), repository('app-old'));
      const rows = await db.repo.findMany({
        orderBy: { githubName: 'asc' },
        where: { githubOwner: owner },
      });
      expect(rows.map((r) => [r.githubName, r.id])).toEqual([
        ['app', second?.id],
        ['app-old', first.repoId],
      ]);
    });

    it('resolves push and check_run by id after a rename', async () => {
      await event('opened', pull(1), repository('old'));
      const { repoId } = await getPr(1);
      await session(repoId);

      await handlePush(
        {
          commits: [{ author: { username: login }, id: 'sha', timestamp: at(1) }],
          ref: 'refs/heads/main',
          repository: repository(),
        },
        db,
        config,
        logger,
      );
      await check(1, 'completed', 'failure');

      expect(await db.sessionCommitLink.count({ where: { repoId } })).toBe(1);
      expect(await db.pRCheckRun.count({ where: { repoId } })).toBe(1);
    });

    it('creates one row when the first deliveries arrive together', async () => {
      await Promise.all([1, 2, 3, 4, 5].map((n) => event('opened', pull(n))));
      expect(await db.repo.count({ where: { githubOwner: owner } })).toBe(1);
      expect(
        await db.pullRequest.count({ where: { repo: { githubId: BigInt(repoGithubId) } } }),
      ).toBe(5);
    });
  });

  describe('redelivery', () => {
    const post = async (deliveryId: string, eventType: string, payload: object) => {
      const body = JSON.stringify(payload);
      const res = await createApp(config, db, logger).request('/webhooks/github', {
        body,
        headers: {
          'x-github-delivery': deliveryId,
          'x-github-event': eventType,
          'x-hub-signature-256': `sha256=${createHmac('sha256', SECRET).update(body).digest('hex')}`,
        },
        method: 'POST',
      });
      return { json: (await res.json()) as { duplicate?: boolean }, status: res.status };
    };
    const opened = () => ({
      action: 'opened',
      installation: null,
      pull_request: pull(1),
      repository: repository(),
    });
    const seed = async (status: string, ageMs: number) => {
      const deliveryId = randomUUID();
      deliveries.push(deliveryId);
      await db.webhookDelivery.create({
        data: {
          deliveryId,
          errorText: status === 'error' ? 'boom' : null,
          eventType: 'pull_request',
          receivedAt: new Date(Date.now() - ageMs),
          status,
        },
      });
      return deliveryId;
    };

    it.each([
      ['error', 0],
      ['received', HOUR],
    ])('reprocesses a delivery left in %s', async (status, age) => {
      const id = await seed(status, age);

      expect((await post(id, 'pull_request', opened())).json.duplicate).toBeUndefined();

      await vi.waitFor(async () => {
        const row = await db.webhookDelivery.findUnique({ where: { deliveryId: id } });
        expect(row).toMatchObject({ errorText: null, status: 'processed' });
      });
      expect((await getPr(1)).state).toBe('OPEN');
    });

    it.each([
      ['processed', HOUR],
      ['received', 0],
    ])('refuses a delivery that is %s', async (status, age) => {
      const id = await seed(status, age);
      const res = await post(id, 'pull_request', opened());
      expect(res).toEqual({
        json: { accepted: true, delivery: id, duplicate: true },
        status: 202,
      });
    });

    it('lets only one of several simultaneous redeliveries through', async () => {
      const id = await seed('error', 0);
      const results = await Promise.all(
        Array.from({ length: 6 }, () => post(id, 'unknown_event', { action: 'x' })),
      );
      expect(results.filter((r) => !r.json.duplicate)).toHaveLength(1);
    });

    it('renames the repo on a repository event', async () => {
      await event('opened', pull(1), repository('old'));
      const id = randomUUID();
      deliveries.push(id);
      await post(id, 'repository', { action: 'renamed', repository: repository('new') });
      await vi.waitFor(async () => {
        expect(await db.repo.findFirst({ where: { githubOwner: owner } })).toMatchObject({
          githubName: 'new',
        });
      });
    });
  });
});
