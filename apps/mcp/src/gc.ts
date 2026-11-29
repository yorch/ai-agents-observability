import { runGcWithLock } from '@ai-agents-observability/oauth';
import type { Logger } from 'pino';

type GcDb = Parameters<typeof runGcWithLock>[0];
type GcLogger = Pick<Logger, 'info' | 'error' | 'debug'>;

export const GC_INTERVAL_MS = 60 * 60_000;
/** First run shortly after boot so a fresh deploy does not wait an hour. */
const GC_FIRST_RUN_DELAY_MS = 60_000;

export type GcHandle = { stop(): void };

/**
 * One GC pass under the transaction-scoped advisory lock. Never throws: GC is
 * housekeeping and must not take the process down. Logs counts only.
 */
export async function runOAuthGcOnce(
  db: GcDb,
  logger: GcLogger,
  now: Date = new Date(),
): Promise<void> {
  try {
    const result = await runGcWithLock(db, now, {
      onStepError: (step, err) => logger.error({ err, step }, 'mcp.oauth_gc.step_failed'),
    });
    if (result === null) {
      logger.debug('mcp.oauth_gc.skipped_lock_held');
    } else {
      logger.info({ ...result }, 'mcp.oauth_gc.done');
    }
  } catch (err) {
    logger.error({ err }, 'mcp.oauth_gc.failed');
  }
}

/**
 * Start the periodic OAuth GC (expired authorization requests, codes,
 * confirmations, old token rows, idle clients). Safe on every replica: the
 * advisory lock makes all but one pass a no-op. Timers are unref'd so they never
 * hold the process open.
 */
export function startOAuthGc(
  db: GcDb,
  logger: GcLogger,
  opts: { intervalMs?: number; firstRunDelayMs?: number } = {},
): GcHandle {
  let running = false;
  const tick = async () => {
    if (running) {
      return;
    }
    running = true;
    try {
      await runOAuthGcOnce(db, logger);
    } finally {
      running = false;
    }
  };
  const first = setTimeout(tick, opts.firstRunDelayMs ?? GC_FIRST_RUN_DELAY_MS);
  const timer = setInterval(tick, opts.intervalMs ?? GC_INTERVAL_MS);
  first.unref();
  timer.unref();
  return {
    stop() {
      clearTimeout(first);
      clearInterval(timer);
    },
  };
}
