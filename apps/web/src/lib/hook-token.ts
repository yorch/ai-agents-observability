import { issueHookToken } from '@ai-agents-observability/auth';
import type { PrismaClient } from '@ai-agents-observability/db';

import { getConfig } from './config';
import { clientIp } from './request-meta';

/** Mints a CLI token for a user who has just authenticated. No token exists without its audit row. */
export function issueAuditedHookToken(
  db: PrismaClient,
  request: Request,
  userId: string,
  justification: string,
): Promise<string> {
  return db.$transaction(async (tx) => {
    const token = await issueHookToken(tx, userId, getConfig().hookTokenTtlDays);
    await tx.auditLog.create({
      data: {
        action: 'HOOK_TOKEN_ISSUED',
        actorUserId: userId,
        ip: clientIp(request.headers),
        justification,
        targetUserId: userId,
        userAgent: request.headers.get('user-agent'),
      },
    });
    return token;
  });
}
