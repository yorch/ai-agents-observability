import type { PrismaClient } from '@ai-agents-observability/db';
import type { Logger } from 'pino';
import { type ChannelConfigRow, dispatchAlert } from '../lib/notify/channel';
import type { EmailConfig } from '../lib/notify/email';
import type { AlertPayload } from '../lib/notify/payload';
import { withJobRun } from './job-run';

type Summary = { sessions: bigint; cost: string | number };

const DAY_MS = 86_400_000;
/** A little under a week, so that a late run does not push the next one back by a day. */
const MIN_GAP_MS = 6.5 * DAY_MS;

/**
 * Sends the weekly aggregate report through the existing, audited notification channels.
 *
 * The scheduler can only fire a job daily, so a `scheduled` run does nothing until a week after
 * the last digest. A manual run always sends.
 */
export async function runSendReportDigest(
  db: PrismaClient,
  logger?: Logger,
  appBaseUrl = '',
  emailConfig?: EmailConfig,
  opts: { scheduled?: boolean } = {},
): Promise<void> {
  const jobName = 'send-report-digest';
  if (opts.scheduled) {
    const last = await db.jobRun.findFirst({
      orderBy: { startedAt: 'desc' },
      select: { startedAt: true },
      // A partly failed digest reached some channels, so it counts as sent.
      where: { jobName, status: { in: ['success', 'partial'] } },
    });
    if (last && Date.now() - last.startedAt.getTime() < MIN_GAP_MS) {
      return;
    }
  }
  await withJobRun(db, jobName, logger, async () => {
    const since = new Date(Date.now() - 7 * DAY_MS);
    const rows = await db.$queryRaw<Summary[]>`
      SELECT COUNT(*) AS sessions, COALESCE(SUM(s.total_cost_usd), 0) AS cost
      FROM interactive_sessions s
      JOIN users u ON u.id = s.user_id AND u.deactivated_at IS NULL
      LEFT JOIN visibility_policies vp ON vp.user_id = u.id
      WHERE s.started_at >= ${since}
        AND COALESCE(vp.share_metadata_with_org, true) = true
    `;
    const summary = rows[0] ?? { cost: 0, sessions: 0n };
    const payload: AlertPayload = {
      description: `Weekly agent digest: ${Number(summary.sessions).toLocaleString()} interactive sessions and $${Number(summary.cost).toFixed(2)} telemetry-derived spend in the last 7 days.`,
      firedAt: new Date().toISOString(),
      ruleName: 'Weekly agent digest',
      severity: 'warn',
      url: `${appBaseUrl}/org/report?range=7`,
    };
    const channels = await db.alertChannelConfig.findMany({ where: { enabled: true } });
    const { failed, sent } = await dispatchAlert(db, channels as ChannelConfigRow[], payload, {
      emailConfig,
      logger,
    });
    const reason = 'See Recent delivery failures on Admin > Alerts.';
    if (sent === 0 && channels.length === 0) {
      throw new Error('No notification channel is enabled. Add one in Admin > Alerts.');
    }
    if (sent === 0) {
      throw new Error(`The digest was not delivered to any channel. ${reason}`);
    }
    if (failed > 0) {
      return {
        partial: `The digest did not reach ${failed} of ${channels.length} channels. ${reason}`,
      };
    }
    return undefined;
  });
}
