import type { PrismaClient } from '@ai-agents-observability/db';
import type { Logger } from 'pino';
import { type ChannelConfigRow, dispatchAlert } from '../lib/notify/channel';
import type { EmailConfig } from '../lib/notify/email';
import type { AlertPayload } from '../lib/notify/payload';
import { withJobRun } from './job-run';

type Summary = { sessions: bigint; cost: string | number };

/** Sends a weekly aggregate report through the existing, audited notification channels. */
export async function runSendReportDigest(
  db: PrismaClient,
  logger?: Logger,
  appBaseUrl = '',
  emailConfig?: EmailConfig,
): Promise<void> {
  const jobName = 'send-report-digest';
  await withJobRun(db, jobName, logger, async () => {
    const since = new Date(Date.now() - 7 * 86_400_000);
    const rows = await db.$queryRaw<
      Summary[]
    >`SELECT COUNT(*) AS sessions, COALESCE(SUM(total_cost_usd), 0) AS cost FROM interactive_sessions WHERE started_at >= ${since}`;
    const summary = rows[0] ?? { cost: 0, sessions: 0n };
    const payload: AlertPayload = {
      description: `Weekly agent digest: ${Number(summary.sessions).toLocaleString()} interactive sessions and $${Number(summary.cost).toFixed(2)} telemetry-derived spend in the last 7 days.`,
      firedAt: new Date().toISOString(),
      ruleName: 'Weekly agent digest',
      severity: 'warn',
      url: `${appBaseUrl}/org/report?range=7`,
    };
    const channels = await db.alertChannelConfig.findMany({ where: { enabled: true } });
    await dispatchAlert(db, channels as ChannelConfigRow[], payload, { emailConfig, logger });
  });
}
