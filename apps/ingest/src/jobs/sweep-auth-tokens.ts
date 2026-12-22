import type { PrismaClient } from '@ai-agents-observability/db';
import type { Logger } from 'pino';

import { type JobRunDb, withJobRun } from './job-run';

/** How long a dead refresh token is kept, for anyone investigating a sign-in. */
const KEEP_DEAD_DAYS = 30;

/**
 * Deletes browser refresh tokens that expired or were revoked over a month ago. Every token
 * rotation adds a row, so without this the table only grows. Hook tokens are left alone: people
 * see their revoked ones in the token list.
 */
export async function runSweepAuthTokens(
  db: JobRunDb & Pick<PrismaClient, 'authToken'>,
  logger?: Logger,
): Promise<void> {
  const jobName = 'sweep-auth-tokens';
  await withJobRun(db, jobName, logger, async () => {
    const before = new Date(Date.now() - KEEP_DEAD_DAYS * 86_400_000);
    const { count } = await db.authToken.deleteMany({
      where: {
        kind: 'REFRESH',
        OR: [{ expiresAt: { lt: before } }, { revokedAt: { lt: before } }],
      },
    });
    logger?.info({ count, jobName }, 'Swept dead refresh tokens');
  });
}
