import { Hono } from 'hono';
import type { Logger } from 'pino';

import type { Config } from './config';
import { oauthRoutes } from './oauth';
import { mcpRoutes } from './server';

/**
 * Builds the HTTP app. This file only wires things together: route logic lives
 * in the sub-apps, which are mounted here as seams (see oauth/index.ts and
 * server/index.ts). Nothing here touches the database, so /health stays a pure
 * liveness check.
 */
export function createApp(config: Config, logger: Logger): Hono {
  const app = new Hono();
  const startedAt = Date.now();

  app.get('/health', (c) =>
    c.json({
      ok: true,
      uptime_s: Math.floor((Date.now() - startedAt) / 1000),
      version: config.git_sha,
    }),
  );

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
