import type { OrgRole } from '@ai-agents-observability/db';
import type { Scope } from '@ai-agents-observability/schemas';
import type { AuditIntent } from './audit';

/** How a request reached us. `web` is a cookie session; `mcp` is an OAuth access token. */
export type Channel =
  | { kind: 'web' }
  | { kind: 'mcp'; clientId: string; jti: string; familyId: string; scopes: ReadonlySet<Scope> };

/** The caller as the access layer sees it. `orgRole` is LIVE at request start. */
export type Principal = { userId: string; orgRole: OrgRole; channel: Channel };

export const WEB_CHANNEL: Channel = { kind: 'web' };

/**
 * Why access was refused. Callers map: web `unauthenticated` to a login redirect
 * and `not_found | forbidden` to `notFound()` (existence hiding); mcp maps them to
 * typed tool errors and `insufficient_scope` to the step-up challenge.
 */
export type Denied = 'unauthenticated' | 'not_found' | 'forbidden' | 'insufficient_scope';

/** How access was obtained. Callers gate on it (e.g. admin_bypass needs `org:sessions` over mcp). */
export type AccessPath = 'self' | 'member_lead' | 'admin_bypass' | 'grant' | 'viewer';

/**
 * A pure access decision. `audit` is what the CALLER must write; a decision
 * never writes, so web and mcp cannot drift on which rows a read produces.
 */
export type Decision<T> =
  | { ok: true; value: T; path: AccessPath; audit: readonly AuditIntent[] }
  | { ok: false; reason: Denied };

export function allow<T>(
  value: T,
  path: AccessPath,
  audit: readonly AuditIntent[] = [],
): Decision<T> {
  return { audit, ok: true, path, value };
}

export function deny(reason: Denied): { ok: false; reason: Denied } {
  return { ok: false, reason };
}
