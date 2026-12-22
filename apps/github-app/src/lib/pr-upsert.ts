import { isUniqueViolation, type PrismaClient } from '@ai-agents-observability/db';
import { extractJiraKeyFromSources } from '@ai-agents-observability/schemas';
import { type RepoPayload, resolveRepo } from './resolve-repo';

type PRState = 'OPEN' | 'CLOSED' | 'MERGED';

/** The state GitHub reports. The abbreviated PR object of a review has no `merged`. */
export function prState(pr: {
  merged?: boolean | null;
  merged_at?: string | null;
  state?: string;
}): PRState {
  if (pr.merged || pr.merged_at) {
    return 'MERGED';
  }
  return pr.state === 'closed' ? 'CLOSED' : 'OPEN';
}

export type PrUpsertResult = {
  /** False when the row already reflects something later than this payload. */
  applied: boolean;
  prNumber: number;
  repoId: string;
};

type PullRequestPayload = {
  additions?: number;
  base: { ref: string };
  body?: string | null;
  changed_files?: number;
  deletions?: number;
  draft?: boolean;
  head: { ref: string };
  html_url: string;
  id: number; // github_id
  labels: Array<{ name: string }>;
  merged: boolean;
  merged_at?: string | null;
  closed_at?: string | null;
  created_at: string;
  number: number;
  requested_reviewers: Array<{ login: string }>;
  title: string;
  updated_at?: string;
  user: { login: string } | null; // null for deleted/ghost accounts
};

export type PrUpsertDb = Pick<PrismaClient, '$transaction' | 'repo' | 'pullRequest' | 'user'>;

// P5-004 originally defined extractJiraKey here; it now lives in
// @ai-agents-observability/schemas so ingest extracts session-level keys with
// the same rules. Re-exported to keep existing imports working.
export { extractJiraKey } from '@ai-agents-observability/schemas';

export async function upsertPullRequest(
  db: PrUpsertDb,
  repoPl: RepoPayload,
  prPl: PullRequestPayload,
  state: PRState,
  // Known Jira project codes (configured ∪ synced); null = accept any key shape.
  jiraProjectAllowlist: ReadonlySet<string> | null = null,
): Promise<PrUpsertResult> {
  // Two webhook deliveries for the same new repo/PR (e.g. opened + synchronize
  // arriving together) can race: both take the create path and one hits a
  // unique-constraint violation (P2002), a known Prisma upsert behaviour. Retry
  // once — the second pass finds the now-existing rows and takes the update path.
  try {
    return await doUpsert(db, repoPl, prPl, state, jiraProjectAllowlist);
  } catch (err) {
    if (isUniqueViolation(err)) {
      return await doUpsert(db, repoPl, prPl, state, jiraProjectAllowlist);
    }
    throw err;
  }
}

async function doUpsert(
  db: PrUpsertDb,
  repoPl: RepoPayload,
  prPl: PullRequestPayload,
  state: PRState,
  jiraProjectAllowlist: ReadonlySet<string> | null,
): Promise<PrUpsertResult> {
  const repo = await resolveRepo(db, repoPl, { create: true });
  if (!repo) {
    throw new Error('upsertPullRequest: repo not created');
  }

  // Resolve authorUserId by login (user is null for deleted/ghost accounts)
  const authorLogin = prPl.user?.login ?? 'ghost';
  const authorUser = prPl.user
    ? await db.user.findUnique({ where: { githubLogin: prPl.user.login } })
    : null;

  // P5-004: extract Jira key — head branch first (the strongest convention),
  // then PR title, then PR body, for repos without disciplined branch naming.
  const jiraKey = extractJiraKeyFromSources(
    jiraProjectAllowlist,
    prPl.head.ref,
    prPl.title,
    prPl.body,
  );

  // Fields that later deliveries may change; the same on create and update.
  const mutable = {
    authorUserId: authorUser?.id ?? null,
    baseBranch: prPl.base.ref,
    closedAt: prPl.closed_at ? new Date(prPl.closed_at) : null,
    headBranch: prPl.head.ref,
    jiraKey,
    labels: prPl.labels.map((l) => l.name),
    mergedAt: prPl.merged_at ? new Date(prPl.merged_at) : null,
    reviewerLogins: prPl.requested_reviewers.map((r) => r.login),
    state,
    title: prPl.title,
    // Diff-stat fields are absent from the abbreviated PR object that
    // non-pull_request webhooks (e.g. pull_request_review) carry. Only
    // overwrite them when the payload actually has them — otherwise a review
    // event would null out metrics a prior pull_request delivery populated.
    ...(prPl.additions !== undefined ? { linesAdded: prPl.additions } : {}),
    ...(prPl.deletions !== undefined ? { linesRemoved: prPl.deletions } : {}),
    ...(prPl.changed_files !== undefined ? { filesChanged: prPl.changed_files } : {}),
    ...(prPl.draft !== undefined ? { isDraft: prPl.draft } : {}),
  };
  const key = { prNumber: prPl.number, repoId: repo.id };

  // Deliveries are processed concurrently and can be redelivered days later, so
  // an old payload may arrive last. The condition sits in the UPDATE itself, not
  // in a read before it, so a concurrent merge cannot slip in between.
  const updated = await db.pullRequest.updateMany({
    data: mutable,
    where: { ...key, ...notOlderThan(state, prPl.updated_at) },
  });
  if (updated.count > 0) {
    return { ...key, applied: true };
  }
  const existing = await db.pullRequest.findUnique({
    select: { prNumber: true },
    where: { repoId_prNumber: key },
  });
  if (existing) {
    return { ...key, applied: false };
  }

  await db.pullRequest.create({
    data: {
      ...mutable,
      ...key,
      authorGithubLogin: authorLogin,
      githubId: BigInt(prPl.id),
      openedAt: new Date(prPl.created_at),
    },
  });
  return { ...key, applied: true };
}

/**
 * Rows this payload may overwrite. A merge is final. An OPEN payload also loses
 * to a close that happened after it, while a genuine reopen is newer than the
 * close. (Two OPEN payloads out of order cannot be told apart: GitHub's
 * `updated_at` is not stored.)
 */
function notOlderThan(state: PRState, updatedAt: string | undefined) {
  if (state === 'MERGED') {
    return {};
  }
  return {
    state: { not: 'MERGED' as const },
    ...(state === 'OPEN' && updatedAt
      ? { OR: [{ closedAt: null }, { closedAt: { lt: new Date(updatedAt) } }] }
      : {}),
  };
}
