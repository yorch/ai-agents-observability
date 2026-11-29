import { Hono } from 'hono';
import { safeError } from '../lib/logger';
import { authorizeRoutes } from './authorize';
import { type OAuthDeps, resolveOAuthDeps } from './deps';
import { securityHeaders } from './http';
import { jwksRoutes } from './jwks';
import { metadataRoutes } from './metadata';
import { registerRoutes } from './register';
import { revokeRoutes } from './revoke';
import { tokenRoutes } from './token';

export {
  configureOAuth,
  createRateLimiter,
  loadOAuthKeys,
  type OAuthConfig,
  type OAuthDeps,
  resetOAuthConfiguration,
} from './deps';
export { protectedResourceMetadataUrl } from './metadata';

/**
 * The OAuth 2.1 authorization server (docs/mcp/DESIGN.md section 1): metadata,
 * JWKS, /oauth/register, /oauth/authorize, /oauth/token, /oauth/revoke.
 *
 * `getDeps` is injected so tests drive the real routes with a fake database; the
 * exported `oauthRoutes` resolves them from `configureOAuth()` (mandatory: a
 * request before it is called fails with a clear startup error).
 */
export function createOAuthRoutes(getDeps: () => Promise<OAuthDeps>): Hono {
  const app = new Hono();
  app.use('/oauth/*', securityHeaders({ noStore: true }));
  app.use('/.well-known/*', securityHeaders({ noStore: false }));

  app.route('/', metadataRoutes(getDeps));
  app.route('/', jwksRoutes(getDeps));
  app.route('/', registerRoutes(getDeps));
  app.route('/', authorizeRoutes(getDeps));
  app.route('/', tokenRoutes(getDeps));
  app.route('/', revokeRoutes(getDeps));

  // An unexpected failure is logged without request data (bodies and query strings
  // carry codes, verifiers and refresh tokens) and answered with an opaque
  // RFC 6749 error. Clients retry on 5xx, so it must still be visible in logs.
  app.onError(async (err, c) => {
    try {
      const deps = await getDeps();
      deps.logger.error({ err: safeError(err), path: c.req.path }, 'mcp.oauth.unhandled_error');
    } catch (depsErr) {
      console.error('mcp.oauth.unhandled_error', safeError(err), safeError(depsErr));
    }
    return c.json({ error: 'server_error', error_description: 'internal error' }, 500, {
      'Cache-Control': 'no-store',
      Pragma: 'no-cache',
    });
  });
  return app;
}

export const oauthRoutes = createOAuthRoutes(resolveOAuthDeps);
