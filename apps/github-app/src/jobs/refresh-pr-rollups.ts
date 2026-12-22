import { computePRRollup, findStalePRRollups } from '@ai-agents-observability/db';
import type { Logger } from 'pino';

import type { AppDb } from '../types';

/** How often recently merged PRs are checked. */
export const ROLLUP_REFRESH_INTERVAL_MS = 15 * 60 * 1_000;

/** Sessions seldom change this long after the merge; the pass at boot covers the rest. */
const RECENT_MERGE_DAYS = 30;

/**
 * Recompute the PR rollups that no longer match their sessions and check runs.
 *
 * The merge webhook computes a rollup once, but a session that merges its own PR
 * is still running then, and queued events or links arrive later. `all: true`
 * (once per boot) checks every PR, which is also how a fix to the rollup formula
 * reaches the rows stored before it: restarting the service is the backfill.
 *
 * Idempotent and read-mostly: a PR whose rollup is right is not written. Never
 * throws, because it runs on a timer.
 */
export async function refreshPRRollups(
  db: AppDb,
  logger: Logger,
  options: { all?: boolean } = {},
): Promise<number> {
  let refreshed = 0;
  try {
    const since = options.all
      ? undefined
      : new Date(Date.now() - RECENT_MERGE_DAYS * 24 * 60 * 60 * 1_000);
    const stale = await findStalePRRollups(db, since);
    for (const { prNumber, repoId } of stale) {
      try {
        await computePRRollup(db, repoId, prNumber);
        refreshed += 1;
      } catch (err) {
        logger.warn({ err, pr: prNumber, repoId }, 'pr.rollup.refresh_failed');
      }
    }
    if (stale.length > 0) {
      logger.info(
        { all: options.all === true, refreshed, stale: stale.length },
        'pr.rollup.refreshed',
      );
    }
  } catch (err) {
    logger.warn({ err }, 'pr.rollup.refresh_error');
  }
  return refreshed;
}
