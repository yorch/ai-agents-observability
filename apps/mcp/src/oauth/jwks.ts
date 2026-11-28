import { Hono } from 'hono';

import type { OAuthDeps } from './deps';
import { publicCors } from './http';

/**
 * RFC 7517 JWKS: the current key plus retired public keys, each with its RFC 7638
 * `kid`. Only public members are ever emitted: `McpPublicKey.jwk` is built from the
 * exported public key, and we additionally pick the fields explicitly.
 */
export function jwksRoutes(getDeps: () => Promise<OAuthDeps>): Hono {
  const app = new Hono();
  app.use('/.well-known/jwks.json', publicCors);
  app.get('/.well-known/jwks.json', async (c) => {
    const { publicKeys } = await getDeps();
    const keys = publicKeys.map((k) => ({
      alg: 'EdDSA',
      crv: k.jwk.crv,
      kid: k.kid,
      kty: k.jwk.kty,
      use: 'sig',
      x: k.jwk.x,
    }));
    return c.json({ keys }, 200, { 'Cache-Control': 'public, max-age=300' });
  });
  return app;
}
