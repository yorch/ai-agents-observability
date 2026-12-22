import type { Logger } from 'pino';

import { recordStaleDeliveries } from '../lib/metrics';
import type { AppDb } from '../types';

/**
 * Report webhook deliveries that were accepted and then never finished.
 *
 * WHAT THIS IS FOR
 *
 * `POST /webhooks/github` writes a `received` row, acks 202, and only then
 * processes, detached, because GitHub allows 10 seconds for the answer. If the
 * process dies between the row and handler completion, the event is lost until
 * someone redelivers it: GitHub does not redeliver on its own, not even after a
 * failure, and its log shows this one as delivered. This makes the population
 * countable and alertable.
 *
 * HOW TO RECOVER
 *
 * Redeliver it from the App's Recent Deliveries (GitHub keeps them for 3 days).
 * The route claims a stale or failed row and runs the handler again. This job
 * cannot do that itself: the payload is not stored. It also does not delete;
 * that is retention's job.
 *
 * WHY THE GRACE PERIOD IS NOT OPTIONAL
 *
 * A delivery being processed right now is legitimately `received`. Handlers make
 * GitHub API calls (`listPRCommitShas`) and several DB writes, so they are not
 * instant. Counting those would make the gauge permanently non-zero on a busy
 * install and train everyone to ignore it — the failure mode of most alerts.
 * Fifteen minutes is far longer than any handler should take and far shorter
 * than the retention window, so a genuinely stuck delivery still surfaces the
 * same day.
 */

/** How long a delivery may legitimately sit in `received` before it counts. */
export const STALE_AFTER_MS = 15 * 60 * 1_000;

/** How often to sweep. Hourly: this is a standing population, not an event. */
export const SWEEP_INTERVAL_MS = 60 * 60 * 1_000;

export async function sweepStaleDeliveries(
  db: AppDb,
  logger: Logger,
  staleAfterMs: number = STALE_AFTER_MS,
): Promise<number> {
  try {
    const cutoff = new Date(Date.now() - staleAfterMs);
    const stale = await db.webhookDelivery.count({
      where: { receivedAt: { lt: cutoff }, status: 'received' },
    });

    recordStaleDeliveries(stale);

    if (stale > 0) {
      // Name the oldest one: a single ancient row and a rising count are
      // different problems, and the id is what makes a delivery findable in
      // GitHub's own webhook log, where it can be redelivered.
      const oldest = await db.webhookDelivery.findFirst({
        orderBy: { receivedAt: 'asc' },
        select: { deliveryId: true, eventType: true, receivedAt: true },
        where: { receivedAt: { lt: cutoff }, status: 'received' },
      });
      logger.warn(
        {
          oldest_delivery: oldest?.deliveryId,
          oldest_event: oldest?.eventType,
          oldest_received_at: oldest?.receivedAt,
          stale,
        },
        'webhook.delivery.stale',
      );
    }

    return stale;
  } catch (err) {
    // Never throw: this runs on a timer beside the retention prune, and a
    // reporting job must not take the service down.
    logger.warn({ err }, 'webhook.delivery.stale_sweep_error');
    return 0;
  }
}
