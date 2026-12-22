import type { PrismaClient } from '@ai-agents-observability/db';
import type { S3Client } from '@aws-sdk/client-s3';
import { Hono } from 'hono';
import type { Logger } from 'pino';

import type { Config } from './config';
import { registry } from './lib/metrics';
import { buildPriceTableRegistry } from './lib/price-tables';
import { sseRequestFromConfig } from './lib/s3';
import { isUnavailable } from './lib/unavailable';
import { authRequired } from './middleware/auth';
import { loggerMiddleware } from './middleware/logger';
import { rateLimitMiddleware } from './middleware/rate-limit';
import { requestIdMiddleware } from './middleware/request-id';
import { adminRouter } from './routes/admin';
import { eventsRouter } from './routes/events';
import { priceTableRouter } from './routes/price-table';
import { transcriptsRouter } from './routes/transcripts';
import type { AppEnv, EventsDb, SessionDb } from './types';

export type { AppEnv };

export type AppDeps = {
  adminSecret?: string;
  checkDb: () => Promise<void>;
  checkS3: () => Promise<void>;
  db: Pick<PrismaClient, 'auditLog' | 'authToken' | 'jobConfig'> & EventsDb & SessionDb;
  logger: Logger;
  s3: { bucket: string; client: S3Client };
};

const priceTables = buildPriceTableRegistry();

/** What a 503 tells the client to wait. A Postgres restart takes about this long. */
const RETRY_AFTER_S = 10;

export function createApp(config: Config, deps: AppDeps): Hono<AppEnv> {
  const app = new Hono<AppEnv>();
  const startedAt = Date.now();

  // requestId → then the request-observability middleware, which times each
  // request once and emits both the res log and the Prometheus HTTP metrics.
  app.use('*', requestIdMiddleware());
  app.use('*', loggerMiddleware(deps.logger));

  app.get('/health', (c) =>
    c.json({
      ok: true,
      uptime_s: Math.floor((Date.now() - startedAt) / 1000),
      version: config.git_sha,
    }),
  );

  app.get('/readyz', async (c) => {
    const [dbResult, s3Result] = await Promise.allSettled([deps.checkDb(), deps.checkS3()]);
    const ok = dbResult.status === 'fulfilled' && s3Result.status === 'fulfilled';
    return c.json(
      {
        checks: {
          postgres: dbResult.status === 'fulfilled' ? 'ok' : 'error',
          s3: s3Result.status === 'fulfilled' ? 'ok' : 'error',
        },
        ok,
      },
      ok ? 200 : 503,
    );
  });

  app.route(
    '/admin',
    adminRouter(deps.db, config.admin_secret, deps.logger, config.trusted_proxy_count),
  );

  // Prometheus metrics — accessible from Prometheus scraper only (no auth needed in dev)
  app.get('/metrics', async (_c) => {
    const output = await registry.metrics();
    return new Response(output, {
      headers: { 'Content-Type': registry.contentType },
    });
  });

  // Public v1 routes — registered before auth middleware so they bypass it
  app.use('/v1/*', rateLimitMiddleware(config.trusted_proxy_count));
  app.route('/v1/price-table', priceTableRouter(priceTables));

  // Auth middleware applies to all remaining /v1/* routes
  app.use('/v1/*', authRequired(deps.db, deps.logger));
  app.route(
    '/v1/events',
    eventsRouter(deps.db, priceTables, deps.logger, config.jira_project_keys),
  );
  const sse = sseRequestFromConfig(config);
  app.route(
    '/v1/transcripts',
    transcriptsRouter(
      {
        db: deps.db,
        s3: deps.s3,
        ...(sse ? { sse } : {}),
      },
      deps.logger,
    ),
  );

  // Catch-all for unhandled throws (e.g. DB errors on the events hot path).
  // Without this, Hono returns an opaque 500 with no structured log — and ingest
  // clients retry, so the normal failure mode would be silent. Log + 500 so the
  // client backs off and we can see the cause.
  //
  // An outage of Postgres or S3 is a 503 instead: the hook deletes what got ten 500s.
  app.onError((err, c) => {
    const reqId = c.get('requestId');
    if (isUnavailable(err)) {
      deps.logger.error({ err, reqId }, 'ingest.dependency_unavailable');
      c.header('Retry-After', String(RETRY_AFTER_S));
      return c.json({ error: 'Service unavailable', request_id: reqId }, 503);
    }
    deps.logger.error({ err, reqId }, 'ingest.unhandled_error');
    return c.json({ error: 'Internal server error', request_id: reqId }, 500);
  });

  return app;
}
