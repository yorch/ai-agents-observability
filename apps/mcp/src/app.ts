import { getPrisma } from '@ai-agents-observability/queries/db';
import { Hono } from 'hono';
import type { Logger } from 'pino';

import type { Config } from './config';
import { oauthRoutes } from './oauth';
import { mcpRoutes } from './server';
import { createDefaultProbes, type ReadinessProbes, readyzRoutes } from './server/readyz';

export type AppOptions = {
  /** Readiness probes (tests inject fakes); defaults to Postgres and the S3 bucket. */
  probes?: ReadinessProbes;
};

/**
 * Builds the HTTP app. This file only wires things together: route logic lives
 * in the sub-apps, which are mounted here as seams (see oauth/index.ts and
 * server/index.ts). `/health` is a pure liveness check with no dependencies;
 * `/readyz` probes Postgres and S3 and is internal-only (not in the ingress allowlist).
 */
export function createApp(config: Config, logger: Logger, opts: AppOptions = {}): Hono {
  const app = new Hono();
  const startedAt = Date.now();

  app.get('/health', (c) =>
    c.json({
      ok: true,
      uptime_s: Math.floor((Date.now() - startedAt) / 1000),
      version: config.git_sha,
    }),
  );

  // The Prisma client is only touched when a probe runs, so building the app needs no database.
  app.route('/', readyzRoutes(opts.probes ?? createDefaultProbes(config, () => getPrisma())));

  // Both sub-apps own absolute paths (/oauth/*, /.well-known/*, /mcp), so they
  // mount at the root.
  app.route('/', oauthRoutes);
  app.route('/', mcpRoutes);

  // Log and return an opaque 500. Clients retry on 5xx, so the failure has to be
  // visible in logs rather than swallowed.
  app.onError((err, c) => {
    logger.error({ err, path: c.req.path }, 'mcp.unhandled_error');
    return c.json({ error: 'Internal server error' }, 500);
  });

  return app;
}
