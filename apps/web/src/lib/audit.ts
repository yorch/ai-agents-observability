import {
  type AuditIntent,
  MAX_JUSTIFICATION_LENGTH,
  MIN_JUSTIFICATION_LENGTH,
  normalizeJustification,
  WEB_CHANNEL,
  writeAudit,
} from '@ai-agents-observability/access';
import type { PrismaClient } from '@ai-agents-observability/db';
import { AuditAction } from '@ai-agents-observability/db';
import { headers } from 'next/headers';

import { logger } from './logger';
import { getPrisma } from './prisma';
import { getRequestId } from './request-context';
import { clientIp } from './request-meta';

export { AuditAction, MAX_JUSTIFICATION_LENGTH, MIN_JUSTIFICATION_LENGTH, normalizeJustification };

export type AuditParams = AuditIntent;

async function requestMeta(): Promise<{ ip: string | null; userAgent: string | null }> {
  try {
    const h = await headers();
    return { ip: clientIp(h), userAgent: h.get('user-agent') };
  } catch {
    return { ip: null, userAgent: null };
  }
}

/**
 * Writes a single audit log row for a privileged cross-user data access.
 * Never throws — errors are logged via the structured logger. Returns `true`
 * when the row was persisted, `false` when the DB insert failed. High-stakes
 * callers (e.g. the transcript proxy) should `await` the result and fail-closed
 * on `false`; lower-stakes call sites may still use `void` for fire-and-forget.
 *
 * Web adapter over `writeAudit` in `@ai-agents-observability/access`: it supplies
 * the request metadata (headers) and the logger.
 */
export async function writeAuditLog(
  params: AuditParams,
  db: Pick<PrismaClient, 'auditLog'> = getPrisma(),
): Promise<boolean> {
  const meta = await requestMeta();
  return writeAudit(db, params, meta, WEB_CHANNEL, {
    onError: (err, i) =>
      logger.error(
        { action: i.action, actorUserId: i.actorUserId, err, reqId: getRequestId() },
        'audit.write_failed',
      ),
  });
}
