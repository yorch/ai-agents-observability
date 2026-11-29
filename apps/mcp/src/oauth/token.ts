import {
  exchangeAuthorizationCode,
  isUuid,
  OAuthError,
  refreshTokens,
  type TokenDeps,
} from '@ai-agents-observability/oauth';
import { Hono } from 'hono';

import { issuerOf, type OAuthDeps, resourceOf } from './deps';
import {
  allowListCors,
  limitOrResponse,
  MINUTE_MS,
  NO_STORE_HEADERS,
  oauthJsonError,
  readForm,
  requestIp,
  tooManyRequests,
} from './http';

const FAILURE_WINDOW_MS = 15 * MINUTE_MS;

export function tokenDeps(deps: OAuthDeps): TokenDeps {
  return {
    githubAllowedOrgSet: Boolean(deps.config.github_allowed_org),
    issuer: issuerOf(deps.config),
    keyPair: deps.keyPair,
    resource: resourceOf(deps.config),
    ...(deps.now ? { now: deps.now() } : {}),
  };
}

/**
 * POST /oauth/token: authorization_code and refresh_token grants for public
 * clients (no client authentication; PKCE is the proof of possession).
 *
 * Rate limits, in this order, all keyed so one party cannot spend another's budget:
 *  1. per IP (before the body is read);
 *  2. per (client_id, IP) request budget;
 *  3. per-IP failure budget (no client_id in the key; see the comment at `failKey`).
 */
export function tokenRoutes(getDeps: () => Promise<OAuthDeps>): Hono {
  const app = new Hono();
  app.use('/oauth/token', allowListCors(getDeps));

  app.post('/oauth/token', async (c) => {
    const deps = await getDeps();
    const ip = requestIp(c, deps);

    const ipLimited = limitOrResponse(c, deps, `token:ip:${ip}`, {
      limit: deps.config.mcp_rate_token_per_min_ip,
      windowMs: MINUTE_MS,
    });
    if (ipLimited) {
      deps.logger.warn({ ip }, 'mcp.oauth.token_rate_limited_ip');
      return ipLimited;
    }

    const form = await readForm(c.req.raw);
    if (!form.ok) {
      return oauthJsonError(c, form.error);
    }
    const p = form.params;
    const clientId = p.get('client_id') ?? '';
    // Only a well-formed id is used as a key part, so garbage cannot mint buckets.
    const clientKey = isUuid(clientId) ? clientId.toLowerCase() : 'invalid';
    // The failure budget is keyed by the (trusted-proxy parsed) IP ONLY. Anything
    // that includes a client_id would let an anonymous caller who has seen a victim's
    // client_id (it is public, in every authorize URL) spend a budget the victim also
    // uses. Failed attempts are charged to the party making them.
    const failKey = `token:fail:${ip}`;
    const failRule = {
      limit: deps.config.mcp_rate_token_failures_per_15min,
      windowMs: FAILURE_WINDOW_MS,
    };

    const clientLimited = limitOrResponse(c, deps, `token:client:${clientKey}:${ip}`, {
      limit: deps.config.mcp_rate_token_per_min_client,
      windowMs: MINUTE_MS,
    });
    if (clientLimited) {
      deps.logger.warn({ client_id: clientKey, ip }, 'mcp.oauth.token_rate_limited_client');
      return clientLimited;
    }
    const failPeek = deps.limiter.peek(failKey, failRule);
    if (!failPeek.allowed) {
      deps.logger.warn({ client_id: clientKey, ip }, 'mcp.oauth.token_failures_limited');
      return tooManyRequests(c, failPeek.retryAfterS);
    }

    const fail = (err: OAuthError): Response => {
      deps.limiter.consume(failKey, failRule);
      deps.logger.info(
        { client_id: clientKey, error: err.code, grant_type: p.get('grant_type') ?? null },
        'mcp.oauth.token_error',
      );
      return oauthJsonError(c, err);
    };

    if (!clientId) {
      return fail(new OAuthError('invalid_client', 'client_id is required'));
    }

    try {
      const grantType = p.get('grant_type');
      const base = tokenDeps(deps);
      let response: Awaited<ReturnType<typeof exchangeAuthorizationCode>>;
      if (grantType === 'authorization_code') {
        const code = p.get('code');
        const redirectUri = p.get('redirect_uri');
        const codeVerifier = p.get('code_verifier');
        if (!code || !redirectUri || !codeVerifier) {
          return fail(
            new OAuthError('invalid_request', 'code, redirect_uri and code_verifier are required'),
          );
        }
        response = await exchangeAuthorizationCode(deps.db, base, {
          clientId,
          code,
          codeVerifier,
          redirectUri,
          resource: p.get('resource') ?? undefined,
        });
      } else if (grantType === 'refresh_token') {
        const refreshToken = p.get('refresh_token');
        if (!refreshToken) {
          return fail(new OAuthError('invalid_request', 'refresh_token is required'));
        }
        response = await refreshTokens(deps.db, base, {
          clientId,
          refreshToken,
          resource: p.get('resource') ?? undefined,
          scope: p.get('scope') ?? undefined,
        });
      } else {
        return fail(
          new OAuthError(
            'unsupported_grant_type',
            'grant_type must be authorization_code or refresh_token',
          ),
        );
      }
      return c.json(response, 200, NO_STORE_HEADERS);
    } catch (err) {
      if (err instanceof OAuthError) {
        return fail(err);
      }
      throw err;
    }
  });

  return app;
}
