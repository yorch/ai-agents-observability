import { formatScopeString, type Scope } from '@ai-agents-observability/schemas';

import { protectedResourceMetadataUrl } from '../oauth/metadata';

/**
 * RFC 6750 / RFC 9728 `WWW-Authenticate` challenges (docs/mcp/DESIGN.md 1.2).
 *
 *  - 401, no or bad credentials: `resource_metadata` points at the protected-resource
 *    metadata so a client can discover the authorization server. There is no `scope`: a
 *    client then asks for everything in that metadata's `scopes_supported` (the MCP scope
 *    selection rule), and the PERSON picks from what their role allows on the consent page,
 *    where nothing is ticked. Naming a minimal scope here made standard clients ask for
 *    that one only, so every other tool stayed out of reach.
 *  - 403 `insufficient_scope`: the same plus the scopes the operation needs, so a
 *    client can run the step-up (re-authorization) flow.
 *
 * Header values are fixed or built from our own constants; nothing the caller sent is
 * echoed back.
 */

type ChallengeConfig = { mcp_public_url: string };

function quoted(value: string): string {
  return `"${value.replaceAll('\\', '\\\\').replaceAll('"', '\\"')}"`;
}

export function unauthorizedChallenge(
  config: ChallengeConfig,
  opts: { invalidToken: boolean },
): string {
  const parts: string[] = [];
  if (opts.invalidToken) {
    parts.push(
      `error="invalid_token"`,
      `error_description=${quoted('The access token is missing, invalid, expired or revoked')}`,
    );
  }
  parts.push(`resource_metadata=${quoted(protectedResourceMetadataUrl(config))}`);
  return `Bearer ${parts.join(', ')}`;
}

/**
 * `required` is the full set the operation needs. The advertised `scope` is the token's
 * current scopes plus the missing ones, so the step-up request does not drop access
 * the user already granted.
 */
export function insufficientScopeChallenge(
  config: ChallengeConfig,
  held: ReadonlySet<Scope>,
  required: readonly Scope[],
): string {
  const wanted = new Set<Scope>([...held, ...required]);
  return (
    `Bearer error="insufficient_scope", ` +
    `error_description=${quoted('The access token lacks a scope this operation needs')}, ` +
    `scope=${quoted(formatScopeString(wanted))}, ` +
    `resource_metadata=${quoted(protectedResourceMetadataUrl(config))}`
  );
}

/** The readable half of the same answer, for a client that shows the error instead. */
export function insufficientScopeMessage(missing: readonly Scope[]): string {
  return (
    `insufficient_scope: this connection was not given ${missing.join(', ')}. ` +
    'Reconnect and tick it on the consent page. If it is not offered there, your role does not allow it.'
  );
}
