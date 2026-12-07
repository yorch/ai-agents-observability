import { isUuid, OAuthError, revokeToken } from '@ai-agents-observability/oauth';
import { Hono } from 'hono';

import { issuerOf, type OAuthDeps, resourceOf } from './deps';
import {
  allowListCors,
  limitIpOrResponse,
  MINUTE_MS,
  NO_STORE_HEADERS,
  oauthJsonError,
  readForm,
  requestIp,
} from './http';

/**
 * POST /oauth/revoke (RFC 7009). Authenticated by possession of the token plus a
 * matching client_id. Whether or not a token existed, matched or was already
 * revoked, a well-formed request gets an empty 200 so the endpoint is not an oracle.
 * Only a malformed request (wrong content type, missing parameters) is an error.
 */
export function revokeRoutes(getDeps: () => Promise<OAuthDeps>): Hono {
  const app = new Hono();
  app.use('/oauth/revoke', allowListCors(getDeps));

  app.post('/oauth/revoke', async (c) => {
    const deps = await getDeps();
    const ip = requestIp(c, deps);

    // Revocation shares the token endpoint's per-IP budget shape.
    const limited = limitIpOrResponse(c, deps, 'revoke:ip:', ip, {
      limit: deps.config.mcp_rate_token_per_min_ip,
      windowMs: MINUTE_MS,
    });
    if (limited) {
      return limited;
    }

    const form = await readForm(c.req.raw);
    if (!form.ok) {
      return oauthJsonError(c, form.error);
    }
    const token = form.params.get('token');
    const clientId = form.params.get('client_id');
    if (!token || !clientId) {
      return oauthJsonError(
        c,
        new OAuthError('invalid_request', 'token and client_id are required'),
      );
    }
    if (isUuid(clientId)) {
      await revokeToken(deps.db, {
        audience: resourceOf(deps.config),
        clientId,
        issuer: issuerOf(deps.config),
        keys: deps.publicKeys,
        token,
        tokenTypeHint: form.params.get('token_type_hint') ?? undefined,
        ...(deps.now ? { now: deps.now() } : {}),
      });
    }
    return c.body(null, 200, NO_STORE_HEADERS);
  });

  return app;
}
