import { SCOPES } from '@ai-agents-observability/schemas';
import { Hono } from 'hono';

import { issuerOf, type OAuthDeps, resourceOf } from './deps';
import { publicCors } from './http';

const CACHE = 'public, max-age=300';

/**
 * RFC 9728 protected-resource metadata and RFC 8414 authorization-server metadata.
 * Both are static functions of config: no database access.
 *
 * `resource` always names the canonical `<MCP_PUBLIC_URL>/mcp`. The path-suffixed
 * URL is the one RFC 9728 section 3.1 derives for that identifier and the one
 * `WWW-Authenticate resource_metadata` advertises. The root form is served as
 * well, with the same document, because some clients probe it first; strict
 * clients that insist on `resource` matching the URL they fetched will simply use
 * the path form (docs/mcp/REVIEW-design.md F10).
 */
export function metadataRoutes(getDeps: () => Promise<OAuthDeps>): Hono {
  const app = new Hono();
  app.use('/.well-known/*', publicCors);

  const protectedResource = async () => {
    const { config } = await getDeps();
    return {
      authorization_servers: [issuerOf(config)],
      bearer_methods_supported: ['header'],
      resource: resourceOf(config),
      resource_name: 'AI Agents Observability',
      scopes_supported: [...SCOPES],
    };
  };

  app.get('/.well-known/oauth-protected-resource/mcp', async (c) =>
    c.json(await protectedResource(), 200, { 'Cache-Control': CACHE }),
  );
  app.get('/.well-known/oauth-protected-resource', async (c) =>
    c.json(await protectedResource(), 200, { 'Cache-Control': CACHE }),
  );

  app.get('/.well-known/oauth-authorization-server', async (c) => {
    const { config } = await getDeps();
    const issuer = issuerOf(config);
    return c.json(
      {
        authorization_endpoint: `${issuer}/oauth/authorize`,
        authorization_response_iss_parameter_supported: true,
        client_id_metadata_document_supported: false,
        code_challenge_methods_supported: ['S256'],
        grant_types_supported: ['authorization_code', 'refresh_token'],
        issuer,
        jwks_uri: `${issuer}/.well-known/jwks.json`,
        registration_endpoint: `${issuer}/oauth/register`,
        response_types_supported: ['code'],
        revocation_endpoint: `${issuer}/oauth/revoke`,
        revocation_endpoint_auth_methods_supported: ['none'],
        scopes_supported: [...SCOPES],
        token_endpoint: `${issuer}/oauth/token`,
        token_endpoint_auth_methods_supported: ['none'],
      },
      200,
      { 'Cache-Control': CACHE },
    );
  });

  return app;
}

/** The URL `WWW-Authenticate resource_metadata` points at (used by the /mcp side). */
export function protectedResourceMetadataUrl(config: Pick<OAuthDeps['config'], 'mcp_public_url'>) {
  return `${config.mcp_public_url}/.well-known/oauth-protected-resource/mcp`;
}
