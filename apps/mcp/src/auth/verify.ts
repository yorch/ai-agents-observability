import type { Channel, Principal } from '@ai-agents-observability/access';
import type { McpPublicKey } from '@ai-agents-observability/auth/server';
import type { OrgRole } from '@ai-agents-observability/db';
import { type DbClient, verifyAccessToken } from '@ai-agents-observability/oauth';
import { ORG_ROLES, type Scope } from '@ai-agents-observability/schemas';

/** A principal that arrived over MCP: the channel carries client, jti, family and scopes. */
export type McpPrincipal = Principal & { channel: Extract<Channel, { kind: 'mcp' }> };

export type BearerExtraction =
  | { kind: 'none' }
  | { kind: 'malformed' }
  | { kind: 'token'; token: string };

/**
 * Pull the bearer token from the Authorization header. The ONLY accepted channel is
 * that header (RFC 6750 section 2.1): never a query parameter, a cookie or a body, so a
 * token cannot leak into URLs, referrers or access logs.
 */
export function extractBearer(headers: Headers): BearerExtraction {
  const raw = headers.get('authorization');
  if (raw === null || raw.trim() === '') {
    return { kind: 'none' };
  }
  const match = /^Bearer +([A-Za-z0-9._~+/-]+=*)$/i.exec(raw.trim());
  if (!match?.[1] || match[1].length > 4096) {
    return { kind: 'malformed' };
  }
  return { kind: 'token', token: match[1] };
}

export type AuthDeps = {
  db: DbClient;
  keys: readonly McpPublicKey[];
  issuer: string;
  /** Canonical resource: `<MCP_PUBLIC_URL>/mcp`. */
  audience: string;
  now?: () => Date;
};

export type AuthResult =
  | { ok: true; principal: McpPrincipal }
  | { ok: false; reason: 'missing' | 'invalid' | 'unavailable' };

/** A database/infrastructure failure, as opposed to a token that simply does not verify. */
function isInfrastructureError(err: unknown): boolean {
  if (!(err instanceof Error)) {
    return false;
  }
  const code = (err as { code?: unknown }).code;
  return (
    err.name.startsWith('PrismaClient') ||
    (typeof code === 'string' && /^(P\d{4}|ECONN\w+|ETIMEDOUT)$/.test(code))
  );
}

const isOrgRole = (v: string): v is OrgRole => (ORG_ROLES as readonly string[]).includes(v);

/**
 * Verify a bearer token: signature, `alg`/`typ`/`iss`/`aud`/`kind`/`exp` (via
 * packages/oauth), then ONE database check that the access row is unrevoked, its
 * family is not revoked and the user is active, returning the LIVE org role. No
 * cache: revocation, deactivation and a role change apply on the next request.
 *
 * Every failure is `invalid`. The caller must not say why (an oracle for probing).
 */
export async function authenticate(headers: Headers, deps: AuthDeps): Promise<AuthResult> {
  const bearer = extractBearer(headers);
  if (bearer.kind === 'none') {
    return { ok: false, reason: 'missing' };
  }
  if (bearer.kind === 'malformed') {
    return { ok: false, reason: 'invalid' };
  }
  try {
    const now = deps.now?.() ?? new Date();
    const verified = await verifyAccessToken(deps.db, bearer.token, {
      audience: deps.audience,
      issuer: deps.issuer,
      keys: deps.keys,
      now,
    });
    if (!isOrgRole(verified.orgRole)) {
      return { ok: false, reason: 'invalid' };
    }
    const scopes: ReadonlySet<Scope> = new Set(verified.scopes);
    // Informational, so its failure must not fail a token that has just verified.
    // The throttle entry is recorded only after a write succeeds: the next request retries.
    await touchLastUsed(deps.db, verified.jti, now).catch(() => {});
    return {
      ok: true,
      principal: {
        channel: {
          clientId: verified.clientId,
          familyId: verified.familyId,
          jti: verified.jti,
          kind: 'mcp',
          scopes,
        },
        orgRole: verified.orgRole,
        userId: verified.userId,
      },
    };
  } catch (err) {
    return { ok: false, reason: isInfrastructureError(err) ? 'unavailable' : 'invalid' };
  }
}

// ── last_used_at ──────────────────────────────────────────────────────────────

const LAST_USED_INTERVAL_MS = 60_000;
const LAST_USED_MAX_ENTRIES = 10_000;
const lastTouched = new Map<string, number>();

/**
 * Records that an access row was used (informational: the Connections page and idle
 * detection; refresh rotation is strict and does not read it). The first write for a
 * `jti` is awaited and the throttle entry is recorded only AFTER it succeeds, so a failed
 * first write is retried on the next request instead of being skipped for a minute.
 * Later updates are throttled to one per minute per `jti` and do not block.
 */
export async function touchLastUsed(db: DbClient, jti: string, now: Date): Promise<void> {
  const last = lastTouched.get(jti);
  if (last !== undefined && now.getTime() - last < LAST_USED_INTERVAL_MS) {
    return;
  }
  if (last === undefined) {
    await db.oAuthToken.updateMany({ data: { lastUsedAt: now }, where: { id: jti } });
  } else {
    db.oAuthToken
      .updateMany({ data: { lastUsedAt: now }, where: { id: jti } })
      .catch(() => undefined);
  }
  lastTouched.set(jti, now.getTime());
  if (lastTouched.size > LAST_USED_MAX_ENTRIES) {
    for (const [key, at] of lastTouched) {
      if (now.getTime() - at >= LAST_USED_INTERVAL_MS) {
        lastTouched.delete(key);
      }
    }
    // Still full of fresh entries: drop the oldest insertions (Map order).
    while (lastTouched.size > LAST_USED_MAX_ENTRIES) {
      const oldest = lastTouched.keys().next();
      if (oldest.done) {
        break;
      }
      lastTouched.delete(oldest.value);
    }
  }
}

/** Test seam. */
export function resetLastUsedThrottle(): void {
  lastTouched.clear();
}
