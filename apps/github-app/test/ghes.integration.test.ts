import { createHmac } from 'node:crypto';
import pino from 'pino';
import { describe, expect, it, vi } from 'vitest';
import { createApp } from '../src/app';
import type { Config } from '../src/config';
import type { PrUpsertDb } from '../src/lib/pr-upsert';
import { upsertPullRequest } from '../src/lib/pr-upsert';
import type { AppDb } from '../src/types';
import closedMergedFixture from './fixtures/ghes/pull_request.closed.merged.json';
import openedFixture from './fixtures/ghes/pull_request.opened.json';
import synchronizeFixture from './fixtures/ghes/pull_request.synchronize.json';

function repoRow(id: string) {
  return {
    defaultBranch: null,
    firstSeenAt: new Date(0),
    githubId: 2001n,
    githubName: 'backend',
    githubOwner: 'acme-corp',
    id,
  };
}

// Deliberately partial test double — `upsertPullRequest` touches only these
// methods, while each generated Prisma delegate carries ~18.
const stubDb = {
  pullRequest: {
    create: vi.fn().mockResolvedValue({}),
    findUnique: vi.fn().mockResolvedValue(null),
    updateMany: vi.fn().mockResolvedValue({ count: 0 }),
  },
  repo: { findMany: vi.fn().mockResolvedValue([repoRow('test-repo-id')]) },
  user: {
    findUnique: vi.fn().mockResolvedValue(null),
  },
} as unknown as PrUpsertDb;

describe('GHES payload compatibility', () => {
  it('pull_request.opened: upserts PR with correct fields', async () => {
    const pr = openedFixture.pull_request;
    const repo = openedFixture.repository;
    const result = await upsertPullRequest(stubDb, repo, pr, 'OPEN');
    expect(result.repoId).toBe('test-repo-id');
    expect(result.prNumber).toBe(42);
    // html_url domain does not affect the result
    expect(stubDb.pullRequest.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ prNumber: 42, repoId: 'test-repo-id' }),
    });
  });

  it('pull_request.synchronize: upserts without error', async () => {
    const pr = synchronizeFixture.pull_request;
    const repo = synchronizeFixture.repository;
    const result = await upsertPullRequest(stubDb, repo, pr, 'OPEN');
    expect(result.prNumber).toBe(42);
  });

  it('pull_request.closed (merged): sets merged state and timestamps', async () => {
    const pr = closedMergedFixture.pull_request;
    const repo = closedMergedFixture.repository;
    const result = await upsertPullRequest(stubDb, repo, pr, 'MERGED');
    expect(result.prNumber).toBe(42);
    // Verify merged fields were passed
    const createMock = stubDb.pullRequest.create as ReturnType<typeof vi.fn>;
    const call = createMock.mock.calls.at(-1)?.[0] as {
      data: { mergedAt: unknown; linesAdded: unknown; linesRemoved: unknown; labels: unknown[] };
    };
    expect(call.data.mergedAt).toBeInstanceOf(Date);
    expect(call.data.linesAdded).toBe(120);
    expect(call.data.linesRemoved).toBe(30);
    expect(call.data.labels).toEqual(['enhancement']);
  });

  it('GHES installation=null does not break upsert', async () => {
    const pr = closedMergedFixture.pull_request;
    const repo = closedMergedFixture.repository;
    // installation is null in GHES fixtures — ensure no crash
    await expect(upsertPullRequest(stubDb, repo, pr, 'MERGED')).resolves.toBeDefined();
  });
});

// ── Full-stack signed-POST tests ──────────────────────────────────────────────

const SECRET = 'test-webhook-secret';

function sign(body: string): string {
  return `sha256=${createHmac('sha256', SECRET).update(body).digest('hex')}`;
}

const appConfig: Config = {
  commit_link_grace_hours: 24,
  database_url: 'postgresql://x',
  git_sha: 'test',
  github_app_id: 1,
  github_app_private_key_b64: '',
  github_app_webhook_secret: SECRET,
  github_host: 'https://github.com',
  jira_project_keys: [],
  log_level: 'error',
  node_env: 'test',
  port: 4001,
  pr_link_lookback_days: 7,
};

const logger = pino({ level: 'silent' });

describe('GHES fixture signed-POST webhooks', () => {
  function makeAppDb(createSpy: ReturnType<typeof vi.fn>): AppDb {
    return {
      jiraIssue: { findMany: async () => [] },
      pRCheckRun: { count: async () => 0 },
      pRRollup: { findUnique: async () => null, upsert: async () => ({}) },
      pullRequest: {
        create: createSpy,
        findUnique: async () => null,
        updateMany: async () => ({ count: 0 }),
      },
      repo: { findMany: async () => [repoRow('repo-id')] },
      session: { findMany: async () => [] },
      sessionPRLink: { createMany: async () => ({}), findMany: async () => [] },
      user: { findUnique: async () => null },
      webhookDelivery: {
        create: async () => ({}),
        deleteMany: async () => ({ count: 0 }),
        update: async () => ({}),
      },
    } as unknown as AppDb;
  }

  it('pull_request.opened fixture: returns 202 and stores the PR', async () => {
    const createSpy = vi.fn().mockResolvedValue({});
    const db = makeAppDb(createSpy);
    const app = createApp(appConfig, db, logger);

    const body = JSON.stringify(openedFixture);
    const res = await app.request('/webhooks/github', {
      body,
      headers: {
        'content-type': 'application/json',
        'x-github-delivery': 'ghes-opened-1',
        'x-github-event': 'pull_request',
        'x-hub-signature-256': sign(body),
      },
      method: 'POST',
    });

    expect(res.status).toBe(202);
    await vi.waitFor(() => expect(createSpy).toHaveBeenCalled());
  });

  it('pull_request.closed.merged fixture: returns 202 and stores the PR', async () => {
    const createSpy = vi.fn().mockResolvedValue({});
    const db = makeAppDb(createSpy);
    const app = createApp(appConfig, db, logger);

    const body = JSON.stringify(closedMergedFixture);
    const res = await app.request('/webhooks/github', {
      body,
      headers: {
        'content-type': 'application/json',
        'x-github-delivery': 'ghes-closed-1',
        'x-github-event': 'pull_request',
        'x-hub-signature-256': sign(body),
      },
      method: 'POST',
    });

    expect(res.status).toBe(202);
    await vi.waitFor(() => expect(createSpy).toHaveBeenCalled());
  });
});
