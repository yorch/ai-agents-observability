import type { AuditAction, Prisma } from '@ai-agents-observability/db';

import { AUDIT_PERSON, type AuditPerson, auditNames } from '../audit-names';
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

/** What an org admin (or the system on their behalf) changes. */
const ADMIN_CHANGE_ACTIONS = [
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

/** Which agent clients people connected, and what the two MCP security alerts are raised from. */
const CONNECTION_ACTIONS = [
  'MCP_CONSENT_GRANTED',
  'MCP_TOKEN_REVOKED',
  'MCP_TOKEN_REUSE_DETECTED',
  'MCP_STEPUP_APPROVED',
  'MCP_STEPUP_DENIED',
] as const satisfies readonly AuditAction[];

/**
 * The admin audit log, by group. Reads of people's data and what people do to their own account
 * are not here: those belong to the person's own audit feed.
 */
export const ADMIN_AUDIT_GROUPS = {
  changes: ADMIN_CHANGE_ACTIONS,
  connections: CONNECTION_ACTIONS,
} as const;
export type AdminAuditGroup = keyof typeof ADMIN_AUDIT_GROUPS;

export const ADMIN_AUDIT_ACTIONS = [...ADMIN_CHANGE_ACTIONS, ...CONNECTION_ACTIONS] as const;
export type AdminAuditAction = (typeof ADMIN_AUDIT_ACTIONS)[number];

export type AdminAuditEntry = {
  action: AuditAction;
  /** Null for a system-written row. */
  actor: AuditPerson | null;
  actorUserId: string | null;
  id: string;
  /** System-written text names people as `user:<id>`; resolve with `people`. */
  justification: string | null;
  target: AuditPerson | null;
  targetSessionId: string | null;
  targetTeam: { name: string } | null;
  targetUserId: string | null;
  ts: Date;
  /** The MCP client's registered name, when an MCP client was involved. */
  via: string | null;
};

/** One page of admin audit entries, newest first, and what the page's filters can offer. */
export async function listAdminAudit(filters: {
  action?: AdminAuditAction | AdminAuditGroup | undefined;
  actorId?: string | undefined;
  /** An MCP client's registered name. One client registers again on every machine. */
  client?: string | undefined;
  page: number;
  pageSize: number;
}): Promise<{
  actors: (AuditPerson & { id: string })[];
  clients: string[];
  people: Map<string, AuditPerson>;
  rows: AdminAuditEntry[];
  total: number;
}> {
  const db = getPrisma();
  const all = { action: { in: [...ADMIN_AUDIT_ACTIONS] } };
  const [actorIds, usedClients] = await Promise.all([
    db.auditLog.groupBy({ by: ['actorUserId'], where: { ...all, actorUserId: { not: null } } }),
    db.auditLogContext.groupBy({
      by: ['clientId'],
      where: { auditLog: all, channel: 'MCP', clientId: { not: null } },
    }),
  ]);
  const [actors, clients] = await Promise.all([
    db.user.findMany({
      select: { id: true, ...AUDIT_PERSON },
      where: { id: { in: actorIds.map((a) => a.actorUserId).filter((id) => id !== null) } },
    }),
    db.oAuthClient.findMany({
      select: { clientName: true, id: true },
      where: { id: { in: usedClients.map((c) => c.clientId).filter((id) => id !== null) } },
    }),
  ]);

  const { action, actorId, client } = filters;
  const where: Prisma.AuditLogWhereInput = {
    action:
      action === 'changes' || action === 'connections'
        ? { in: [...ADMIN_AUDIT_GROUPS[action]] }
        : (action ?? all.action),
    ...(actorId ? { actorUserId: actorId } : {}),
    ...(client
      ? {
          context: {
            channel: 'MCP',
            clientId: { in: clients.filter((c) => c.clientName === client).map((c) => c.id) },
          },
        }
      : {}),
  };
  const [total, rows] = await Promise.all([
    db.auditLog.count({ where }),
    db.auditLog.findMany({
      include: {
        actor: { select: AUDIT_PERSON },
        context: { select: { channel: true, clientId: true } },
        targetTeam: { select: { name: true } },
        targetUser: { select: AUDIT_PERSON },
      },
      orderBy: [{ ts: 'desc' }, { id: 'desc' }],
      skip: (filters.page - 1) * filters.pageSize,
      take: filters.pageSize,
      where,
    }),
  ]);
  const { people, viaOf } = await auditNames(db, rows);
  return {
    actors,
    clients: [...new Set(clients.map((c) => c.clientName))].sort((a, b) => a.localeCompare(b)),
    people,
    rows: rows.map((r) => ({
      action: r.action,
      actor: r.actor,
      actorUserId: r.actorUserId,
      id: r.id.toString(),
      justification: r.justification,
      target: r.targetUser,
      targetSessionId: r.targetSessionId,
      targetTeam: r.targetTeam,
      targetUserId: r.targetUserId,
      ts: r.ts,
      via: viaOf(r),
    })),
    total,
  };
}
