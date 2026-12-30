import { createClient } from '@ai-agents-observability/db';
import pino from 'pino';
import { createApp } from './app';
import { loadConfig } from './config';
import { ROLLUP_REFRESH_INTERVAL_MS, refreshPRRollups } from './jobs/refresh-pr-rollups';
import { SWEEP_INTERVAL_MS, sweepStaleDeliveries } from './jobs/sweep-stale-deliveries';
import { drainInFlight, inFlightCount } from './lib/in-flight';

const config = loadConfig();

const logger = pino({
  level: config.log_level,
  ...(config.node_env !== 'production' ? { transport: { target: 'pino-pretty' } } : {}),
});

const db = createClient(config.database_url);

const app = createApp(config, db, logger);

const server = Bun.serve({ fetch: app.fetch, port: config.port });

logger.info({ port: config.port, version: config.git_sha }, 'github-app service started');

// Retention: prune webhook_deliveries older than 30 days (P2-009). Daily sweep.
const RETENTION_DAYS = 30;
const DAY_MS = 24 * 60 * 60 * 1_000;
async function pruneWebhookDeliveries(): Promise<void> {
  try {
    const cutoff = new Date(Date.now() - RETENTION_DAYS * DAY_MS);
    const { count } = await db.webhookDelivery.deleteMany({
      where: { receivedAt: { lt: cutoff } },
    });
    if (count > 0) {
      logger.info({ count }, 'webhook.retention.pruned');
    }
  } catch (err) {
    logger.warn({ err }, 'webhook.retention.error');
  }
}
void pruneWebhookDeliveries();
const retentionTimer = setInterval(pruneWebhookDeliveries, DAY_MS);
retentionTimer.unref();

// Report deliveries accepted from GitHub and then never finished, so that they
// can be redelivered. See the job's header.
void sweepStaleDeliveries(db, logger);
const staleSweepTimer = setInterval(() => void sweepStaleDeliveries(db, logger), SWEEP_INTERVAL_MS);
staleSweepTimer.unref();

// Keep PR rollups in step with sessions that go on after the merge. The first
// pass checks every PR, which also repairs rows an older version computed wrong.
void refreshPRRollups(db, logger, { all: true });
const rollupTimer = setInterval(
  () => void refreshPRRollups(db, logger),
  ROLLUP_REFRESH_INTERVAL_MS,
);
rollupTimer.unref();

// Container runtimes send SIGKILL about 10 s after the first signal, so finish before that.
const SHUTDOWN_GRACE_MS = 8_000;

let shuttingDown = false;
async function shutdown(signal: string): Promise<void> {
  if (shuttingDown) {
    return;
  }
  shuttingDown = true;
  logger.info({ inFlight: inFlightCount(), signal }, 'starting graceful shutdown');
  setTimeout(() => {
    logger.warn('graceful shutdown timeout exceeded, forcing exit');
    process.exit(1);
  }, SHUTDOWN_GRACE_MS + 1_000).unref();

  // Stop taking deliveries, then let the handlers already acknowledged with a 202
  // finish: GitHub counts those as delivered and will not send them again. An idle
  // keep-alive connection can hold server.stop() open, so it gets the same limit.
  const [drained] = await Promise.all([
    drainInFlight(SHUTDOWN_GRACE_MS),
    Promise.race([server.stop(false), Bun.sleep(SHUTDOWN_GRACE_MS)]),
  ]);
  if (!drained) {
    // The stale-delivery sweep reports these on the next start, for redelivery.
    logger.warn({ inFlight: inFlightCount() }, 'webhook handlers still running at shutdown');
  }
  await db.$disconnect();
  process.exit(0);
}

process.on('SIGTERM', () => void shutdown('SIGTERM'));
process.on('SIGINT', () => void shutdown('SIGINT'));
