import { startAuthorization } from '@ai-agents-observability/oauth';
import { Hono } from 'hono';
import { consumeIp } from '../lib/rate-limit';
import { issuerOf, type OAuthDeps, resourceOf } from './deps';
import { escapeHtml, MINUTE_MS, NO_STORE_HEADERS, requestIp } from './http';

/**
 * A plain, static error page. It carries no client-controlled text: the reasons
 * come from the oauth core's fixed strings and are escaped anyway. It never
 * redirects, because at this point the redirect_uri is not trusted.
 */
function errorPage(status: 400 | 429, title: string, detail: string): Response {
  const body = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${escapeHtml(title)}</title></head><body><h1>${escapeHtml(title)}</h1><p>${escapeHtml(detail)}</p><p>Return to the application that sent you here and start again.</p></body></html>`;
  return new Response(body, {
    headers: {
      ...NO_STORE_HEADERS,
      'Content-Type': 'text/html; charset=utf-8',
    },
    status,
  });
}

function redirect(location: string): Response {
  return new Response(null, { headers: { ...NO_STORE_HEADERS, Location: location }, status: 302 });
}

/**
 * GET /oauth/authorize. Validates the request through the oauth core, persists the
 * pending request, and sends the browser to the web consent page. It never renders
 * consent itself and never redirects to a client-supplied URI before the core has
 * matched it against the client's registered URIs.
 */
export function authorizeRoutes(getDeps: () => Promise<OAuthDeps>): Hono {
  const app = new Hono();

  app.get('/oauth/authorize', async (c) => {
    const deps = await getDeps();
    const ip = requestIp(c, deps);

    const decision = consumeIp(
      deps.limiter,
      'authorize:ip:',
      ip,
      { limit: deps.config.mcp_rate_authorize_per_min_ip, windowMs: MINUTE_MS },
      deps.config.mcp_rate_ipv6_prefix_ceiling_multiplier,
    );
    if (!decision.allowed) {
      deps.logger.warn({ ip }, 'mcp.oauth.authorize_rate_limited');
      const res = errorPage(429, 'Too many requests', 'Please wait a moment and try again.');
      res.headers.set('Retry-After', String(decision.retryAfterS));
      return res;
    }

    // Repeated parameters survive as arrays so the core can reject them.
    const params = c.req.queries();
    const result = await startAuthorization(deps.db, params, {
      issuer: issuerOf(deps.config),
      ...(deps.now ? { now: deps.now() } : {}),
      resource: resourceOf(deps.config),
    });

    switch (result.kind) {
      case 'error_page':
        return errorPage(400, 'Authorization request not valid', result.description);
      case 'redirect_error':
        return redirect(result.redirectUrl);
      case 'ok': {
        // The web origin is config, never client-influenced; the id is base64url.
        const url = `${deps.config.web_public_url}/oauth/consent?request=${encodeURIComponent(result.requestId)}`;
        deps.logger.info({ client_id: result.clientId }, 'mcp.oauth.authorize_started');
        return redirect(url);
      }
    }
  });

  return app;
}
