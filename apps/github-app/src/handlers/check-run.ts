import { countFailedChecks } from '@ai-agents-observability/db';
import { parseRepoFullName } from '@ai-agents-observability/github';
import type { Logger } from 'pino';
import { resolveRepo } from '../lib/resolve-repo';
import type { AppDb } from '../types';

// The check_run payload shape we consume — kept structural (not the full
// octokit type) because webhooks.ts parses the body as a plain object.
export type CheckRunPayload = {
  action?: string;
  check_run?: {
    completed_at: string | null;
    conclusion: string | null;
    head_sha?: string;
    id: number;
    name: string;
    pull_requests: Array<{ number: number }>;
    started_at: string | null;
    status: string;
  };
  repository?: { full_name?: string; id?: number };
};

/**
 * check_run webhook → per-run outcome rows in pr_check_runs (created/updated in
 * place across queued→in_progress→completed deliveries). The P5-005
 * check_failures_count on pr_rollups is derived from those rows — a count of
 * failing runs, recomputed whenever a run lands with a conclusion — so
 * redeliveries can never drift the counter. Rows are only written for PRs we
 * already track — the FK to pull_requests is intentional.
 */
export async function handleCheckRun(
  payload: CheckRunPayload,
  db: AppDb,
  logger: Logger,
): Promise<void> {
  const checkRun = payload.check_run;
  const repoFullName = payload.repository?.full_name;
  const repoGithubId = payload.repository?.id;
  if (!checkRun || !repoFullName || !repoGithubId) {
    return;
  }

  if (!parseRepoFullName(repoFullName)) {
    logger.warn({ repoFullName }, 'check_run: unexpected repository full_name format');
    return;
  }

  const prNumbers = (checkRun.pull_requests ?? []).map((pr) => pr.number);
  if (prNumbers.length === 0) {
    return;
  }

  // Resolve repo once — all PRs in this check_run belong to the same repo.
  const repo = await resolveRepo(
    db,
    { full_name: repoFullName, id: repoGithubId },
    { create: false },
  );
  if (!repo) {
    return;
  }

  const tracked = await db.pullRequest.findMany({
    select: { prNumber: true },
    where: { prNumber: { in: prNumbers }, repoId: repo.id },
  });

  for (const { prNumber } of tracked) {
    const run = { githubId: BigInt(checkRun.id), prNumber, repoId: repo.id };
    const outcome = {
      completedAt: checkRun.completed_at ? new Date(checkRun.completed_at) : null,
      conclusion: checkRun.conclusion,
      status: checkRun.status,
    };
    const { count: created } = await db.pRCheckRun.createMany({
      data: [
        {
          ...run,
          ...outcome,
          headSha: checkRun.head_sha ?? null,
          name: checkRun.name,
          startedAt: checkRun.started_at ? new Date(checkRun.started_at) : null,
        },
      ],
      skipDuplicates: true,
    });
    if (created === 0) {
      // Deliveries can apply out of order: an `in_progress` that arrives after
      // `completed` must not erase the conclusion.
      await db.pRCheckRun.updateMany({
        data: outcome,
        where: checkRun.status === 'completed' ? run : { ...run, status: { not: 'completed' } },
      });
    }

    // Recompute (not increment) once a conclusion exists, so the counter always
    // equals the number of failing runs regardless of redeliveries.
    if (checkRun.conclusion !== null) {
      const failures = await countFailedChecks(db, repo.id, prNumber);
      await db.pRRollup.updateMany({
        data: { checkFailuresCount: failures },
        where: { prNumber, repoId: repo.id },
      });
    }
  }
}
