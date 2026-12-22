import { issueHookToken } from '@ai-agents-observability/auth';
import type { PrismaClient } from '@ai-agents-observability/db';

import { z } from 'zod';

import { getConfig } from './config';
import { clientIp } from './request-meta';

const MAX_LABEL_LENGTH = 100;

/**
 * The machine name `aiot login` sends, so its owner can tell their tokens apart. Optional: older
 * CLIs do not send one, and an unusable one must not fail the login.
 */
export const machineLabelField = z
  .string()
  .transform((s) =>
    s
      .replace(/[\p{C}\s]+/gu, ' ')
      .trim()
      .slice(0, MAX_LABEL_LENGTH),
  )
  .optional()
  .catch(undefined);

/** Mints a CLI token for a user who has just authenticated. No token exists without its audit row. */
export function issueAuditedHookToken(
  db: PrismaClient,
  request: Request,
  userId: string,
  justification: string,
  machineLabel?: string,
): Promise<string> {
  return db.$transaction(async (tx) => {
    const token = await issueHookToken(tx, userId, getConfig().hookTokenTtlDays, machineLabel);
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
