import type { PrismaClient } from '@ai-agents-observability/db';
import type { Logger } from 'pino';
import { withJobRun } from './job-run';

/**
 * Sweeps sessions with status='ACTIVE' and lastEventAt < now() - 24h to status='ABANDONED'.
 * Uses pg advisory lock to avoid duplicate concurrent runs.
 * Writes a JobRun row for observability.
 */
export async function runSweepAbandoned(db: PrismaClient, logger?: Logger): Promise<void> {
  const jobName = 'sweep-abandoned';
  await withJobRun(db, jobName, logger, async () => {
    const cutoff = new Date(Date.now() - 24 * 60 * 60 * 1000);

    const result = await db.session.updateMany({
      data: { status: 'ABANDONED' },
      where: {
        lastEventAt: { lt: cutoff },
        status: 'ACTIVE',
      },
    });

    logger?.info({ count: result.count, jobName }, 'Swept abandoned sessions');
  });
}
