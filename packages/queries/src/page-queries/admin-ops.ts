import type { AuditAction, Prisma } from '@ai-agents-observability/db';

import { getPrisma } from '../db';

// Reads behind the operations pages under `/admin`: job run history and the admin audit log.

export type JobRunEntry = {
  errorText: string | null;
  finishedAt: Date | null;
  jobName: string;
  startedAt: Date;
  status: string;
};

/** The last `perJob` runs of every job, newest first. */
export function getJobRunHistory(perJob = 5): Promise<JobRunEntry[]> {
  return getPrisma().$queryRaw<JobRunEntry[]>`
    SELECT job_name AS "jobName", started_at AS "startedAt", finished_at AS "finishedAt",
           status, error_text AS "errorText"
    FROM (
      SELECT *, row_number() OVER (PARTITION BY job_name ORDER BY started_at DESC, id DESC) AS n
      FROM job_runs
    ) r
    WHERE n <= ${perJob}
    ORDER BY job_name, started_at DESC, id DESC
  `;
}

/**
 * What an org admin (or the system on their behalf) changes. Reads of people's data and what
 * people do to their own account are not here: those belong to the person's own audit feed.
 */
export const ADMIN_AUDIT_ACTIONS = [
  'ROLE_GRANT',
  'RETENTION_OVERRIDE_CHANGED',
  'GRANT_REQUESTED',
  'GRANT_APPROVED',
  'GRANT_DENIED',
  'GRANT_REVOKED',
  'ADMIN_JOB_TRIGGERED',
  'ADMIN_JOB_CONFIG_CHANGED',
  'ALERT_RULE_CHANGED',
  'ALERT_CHANNEL_CHANGED',
  'ALERT_SILENCED',
  'ALERT_ACKNOWLEDGED',
  'MODEL_POLICY_CHANGED',
] as const satisfies readonly AuditAction[];

export type AdminAuditAction = (typeof ADMIN_AUDIT_ACTIONS)[number];

const PERSON = { displayName: true, email: true, githubLogin: true } satisfies Prisma.UserSelect;

/** One page of admin audit entries, newest first, and the people who appear as actors. */
export async function listAdminAudit(filters: {
  action?: AdminAuditAction | undefined;
  actorId?: string | undefined;
  page: number;
  pageSize: number;
}) {
  const db = getPrisma();
  const admin = { action: { in: [...ADMIN_AUDIT_ACTIONS] } };
  const where = {
    action: filters.action ?? admin.action,
    ...(filters.actorId ? { actorUserId: filters.actorId } : {}),
  };
  const [total, rows, actorIds] = await Promise.all([
    db.auditLog.count({ where }),
    db.auditLog.findMany({
      include: {
        actor: { select: PERSON },
        targetTeam: { select: { name: true } },
        targetUser: { select: PERSON },
      },
      orderBy: [{ ts: 'desc' }, { id: 'desc' }],
      skip: (filters.page - 1) * filters.pageSize,
      take: filters.pageSize,
      where,
    }),
    db.auditLog.groupBy({ by: ['actorUserId'], where: { ...admin, actorUserId: { not: null } } }),
  ]);
  const actors = await db.user.findMany({
    select: { id: true, ...PERSON },
    where: { id: { in: actorIds.map((a) => a.actorUserId).filter((id) => id !== null) } },
  });
  return { actors, rows, total };
}
