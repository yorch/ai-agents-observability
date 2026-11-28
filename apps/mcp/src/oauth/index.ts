import { Hono } from 'hono';

/**
 * Seam for the OAuth 2.1 authorization server (docs/mcp/DESIGN.md section 1):
 * metadata, JWKS, /oauth/register, /oauth/authorize, /oauth/token, /oauth/revoke.
 *
 * Owned by M18. It is an empty router until then, mounted by app.ts, so the
 * OAuth work edits only files under src/oauth/ and does not touch app.ts.
 */
export const oauthRoutes = new Hono();
