import { hashToken } from '@ai-agents-observability/auth';
import type { PrismaClient } from '@ai-agents-observability/db';
import type { MiddlewareHandler } from 'hono';
import type { Logger } from 'pino';

import type { AppEnv } from '../types';

type DbClient = Pick<PrismaClient, 'authToken'>;

type CachedUser = { expiresAt: Date | null; id: string; kind: 'HOOK' };
type CacheEntry = { expiresAt: number; value: CachedUser };

// Token verification cache TTL. A revoked token may remain usable for up to
// this long after revocation, since the cache stores only {id, kind, expiresAt}
// and does not re-check revokedAt on cache hits. The TTL is deliberately short
// (5s) so that a dashboard "Revoke" action takes effect quickly. A true
// instant-invalidation would require inter-process pub/sub (e.g. Redis) which
// is out of scope for this single-tenant system.
const TOKEN_CACHE_TTL_MS = 5_000;
/** How stale `last_used_at` may get. It answers "is this machine still in use?", so a write per
 * batch would be wasted. */
const LAST_USED_INTERVAL_MS = 15 * 60 * 1_000;
const CCT_PREFIX = 'cct_';

class TtlCache {
  private readonly store = new Map<string, CacheEntry>();

  get(key: string): CachedUser | undefined {
    const entry = this.store.get(key);
    if (!entry || entry.expiresAt < Date.now()) {
      this.store.delete(key);
      return undefined;
    }
    return entry.value;
  }

  set(key: string, value: CachedUser): void {
    this.store.set(key, { expiresAt: Date.now() + TOKEN_CACHE_TTL_MS, value });
  }

  delete(key: string): void {
    this.store.delete(key);
  }
}

/**
 * Records that a token was used, at most once per interval across all replicas. Not awaited, and a
 * failure is only logged: it must never cost or delay a delivery.
 */
function touchLastUsed(
  db: DbClient,
  logger: Logger,
  token: { id: string; lastUsedAt: Date | null },
  now: Date,
): void {
  const staleBefore = new Date(now.getTime() - LAST_USED_INTERVAL_MS);
  if (token.lastUsedAt && token.lastUsedAt > staleBefore) {
    return;
  }
  db.authToken
    .updateMany({
      data: { lastUsedAt: now },
      where: { id: token.id, OR: [{ lastUsedAt: null }, { lastUsedAt: { lte: staleBefore } }] },
    })
    .catch((err: unknown) => logger.warn({ err }, 'auth: could not record token use'));
}

export function authRequired(db: DbClient, logger: Logger): MiddlewareHandler<AppEnv> {
  const cache = new TtlCache();

  return async (c, next) => {
    const authHeader = c.req.header('authorization');

    if (!authHeader?.startsWith('Bearer ')) {
      return c.json({ error: 'Unauthorized' }, 401);
    }

    const token = authHeader.slice(7);

    if (!token.startsWith(CCT_PREFIX)) {
      return c.json({ error: 'Unauthorized' }, 401);
    }

    const tokenHash = hashToken(token);
    const now = new Date();

    let user = cache.get(tokenHash);

    if (!user) {
      const record = await db.authToken.findFirst({
        include: { user: { select: { deactivatedAt: true } } },
        where: { tokenHash },
      });

      if (!record) {
        logger.warn({ reqId: c.get('requestId') }, 'auth: token not found');
        return c.json({ error: 'Unauthorized' }, 401);
      }

      if (record.revokedAt) {
        logger.warn({ reqId: c.get('requestId') }, 'auth: token revoked');
        return c.json({ error: 'Unauthorized' }, 401);
      }

      if (record.expiresAt && record.expiresAt < now) {
        logger.warn({ reqId: c.get('requestId') }, 'auth: token expired');
        return c.json({ error: 'Unauthorized' }, 401);
      }

      if (record.kind !== 'HOOK') {
        logger.warn({ kind: record.kind, reqId: c.get('requestId') }, 'auth: wrong token kind');
        return c.json({ error: 'Unauthorized' }, 401);
      }

      if (record.user.deactivatedAt) {
        logger.warn({ reqId: c.get('requestId') }, 'auth: user deactivated');
        return c.json({ error: 'Unauthorized' }, 401);
      }

      user = { expiresAt: record.expiresAt, id: record.userId, kind: record.kind };
      // revokedAt and deactivatedAt are not cached; both take effect within
      // TOKEN_CACHE_TTL_MS (5s).
      cache.set(tokenHash, user);
      touchLastUsed(db, logger, record, now);
    } else if (user.expiresAt && user.expiresAt < now) {
      cache.delete(tokenHash);
      logger.warn({ reqId: c.get('requestId') }, 'auth: cached token expired');
      return c.json({ error: 'Unauthorized' }, 401);
    }

    c.set('user', user);
    return await next();
  };
}
