import type { PrismaClient } from '@ai-agents-observability/db';

type BackfillDb = Pick<PrismaClient, 'session' | 'sessionPRLink' | 'pullRequest'>;

type HeadPayload = { ref: string; repo?: { id: number } | null };

/**
 * The PR's head branch if sessions may be matched to it by name, else null.
 *
 * Sessions record a branch of the base repo. A fork's `main` is a different
 * branch with the same name, and matching it would attach every recent session
 * on our own `main` to a stranger's PR. `head.repo` is null once the fork is
 * deleted. Work on the default branch itself is never one PR's work either.
 */
export function matchableHeadBranch(
  head: HeadPayload,
  repo: { default_branch?: string | null | undefined; id: number },
): string | null {
  return head.repo?.id === repo.id && head.ref !== repo.default_branch ? head.ref : null;
}

type SessionIdRow = { sessionId: string };

export type BackfillOptions = {
  // Sessions starting up to this many days before the PR opened are candidates.
  lookbackDays?: number;
  // Commit SHAs belonging to the PR. A session whose git_commit is one of these
  // links even when its branch name doesn't match head_branch (rebased/renamed
  // branches, squash merges, forks).
  commitShas?: string[];
};

const DEFAULT_LOOKBACK_DAYS = 7;

export async function backfillPRLinks(
  db: BackfillDb,
  repoId: string,
  prNumber: number,
  // Null when the branch name says nothing about the PR (fork, default branch).
  headBranch: string | null,
  prOpenedAt: Date | null,
  options: BackfillOptions = {},
): Promise<number> {
  const lookbackDays = options.lookbackDays ?? DEFAULT_LOOKBACK_DAYS;
  const commitShas = options.commitShas ?? [];

  // Window: sessions on this branch starting up to `lookbackDays` before the PR opened
  const windowStart = prOpenedAt
    ? new Date(prOpenedAt.getTime() - lookbackDays * 24 * 60 * 60 * 1000)
    : new Date(0);

  // Match on branch name OR on the session's start commit being one of the
  // PR's commits — the SHA path survives branch renames and rebases that the
  // exact-string branch match misses.
  const matchers: object[] = headBranch === null ? [] : [{ gitBranch: headBranch }];
  if (commitShas.length > 0) {
    matchers.push({ gitCommit: { in: commitShas } });
  }
  if (matchers.length === 0) {
    return 0;
  }

  const sessions = (await db.session.findMany({
    select: { sessionId: true },
    where: {
      OR: matchers,
      prLinks: { none: { prNumber, repoId } },
      repoId,
      startedAt: { gte: windowStart },
    },
  })) as SessionIdRow[];

  if (sessions.length === 0) {
    return 0;
  }

  await db.sessionPRLink.createMany({
    data: sessions.map((s) => ({
      linkSource: 'WEBHOOK_RECONCILE',
      prNumber,
      repoId,
      sessionId: s.sessionId,
    })),
    skipDuplicates: true,
  });

  return sessions.length;
}
