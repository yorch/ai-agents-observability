import { OAuthError, registerClient, registrationResponse } from '@ai-agents-observability/oauth';
import { Hono } from 'hono';

import type { OAuthDeps } from './deps';
import {
  allowListCors,
  BodyTooLargeError,
  HOUR_MS,
  limitIpOrResponse,
  MAX_JSON_BYTES,
  mediaType,
  oauthJsonError,
  readBoundedText,
  requestIp,
} from './http';

/** Soft global alarm (DESIGN 1.3): logged, never enforced, so it cannot be exhausted into an outage. */
export const REGISTRATIONS_ALARM_PER_DAY = 2000;
const DAY_MS = 24 * HOUR_MS;

/** POST /oauth/register (RFC 7591), public clients only. */
export function registerRoutes(getDeps: () => Promise<OAuthDeps>): Hono {
  const app = new Hono();
  app.use('/oauth/register', allowListCors(getDeps));

  let windowStart = 0;
  let windowCount = 0;
  let alarmed = false;

  app.post('/oauth/register', async (c) => {
    const deps = await getDeps();
    const ip = requestIp(c, deps);

    const limited = limitIpOrResponse(c, deps, 'register:ip:', ip, {
      limit: deps.config.mcp_rate_register_per_hour_ip,
      windowMs: HOUR_MS,
    });
    if (limited) {
      deps.logger.warn({ ip }, 'mcp.oauth.register_rate_limited');
      return limited;
    }

    if (mediaType(c.req.raw) !== 'application/json') {
      return oauthJsonError(
        c,
        new OAuthError('invalid_client_metadata', 'content type must be application/json'),
      );
    }
    let text: string;
    try {
      text = await readBoundedText(c.req.raw, MAX_JSON_BYTES);
    } catch (err) {
      if (err instanceof BodyTooLargeError) {
        return oauthJsonError(
          c,
          new OAuthError('invalid_client_metadata', 'request body too large', 413),
        );
      }
      throw err;
    }
    let body: unknown;
    try {
      body = JSON.parse(text);
    } catch {
      return oauthJsonError(
        c,
        new OAuthError('invalid_client_metadata', 'body must be valid JSON'),
      );
    }

    try {
      const now = deps.now?.() ?? new Date();
      const registered = await registerClient(deps.db, body, { ip, now });

      const t = now.getTime();
      if (t - windowStart >= DAY_MS) {
        windowStart = t;
        windowCount = 0;
        alarmed = false;
      }
      windowCount += 1;
      if (windowCount > REGISTRATIONS_ALARM_PER_DAY && !alarmed) {
        alarmed = true;
        deps.logger.warn({ count: windowCount }, 'mcp.oauth.registrations_over_soft_threshold');
      }
      deps.logger.info({ client_id: registered.clientId, ip }, 'mcp.oauth.client_registered');
      return c.json(registrationResponse(registered), 201, {
        'Cache-Control': 'no-store',
        Pragma: 'no-cache',
      });
    } catch (err) {
      if (err instanceof OAuthError) {
        return oauthJsonError(c, err);
      }
      throw err;
    }
  });
  return app;
}
