import { auditInTx } from '@ai-agents-observability/access';
import { expiredTranscriptsSql, Prisma } from '@ai-agents-observability/db';

import type { ActionCtx } from './ctx';
import { type ActionOutcome, actionFail, actionOk } from './errors';
import { inTransaction, lockActor, type Tx } from './roles';

export type SetTeamRetentionInput = {
  teamId: string;
  /** `null` clears the override (team reverts to the global default). */
  retentionDays: number | null;
  /**
   * Refuse to save a change that deletes more transcripts until `confirm` repeats the token of
   * the number currently true. A caller with its own approval step (mcp) leaves this out.
   */
  guard?: { confirm?: string | undefined; defaultDays: number; maxDays: number };
};

export type RetentionConfirmation = {
  /** Stored transcripts the next cleanup deletes if the change is saved. */
  count: number;
  /** When that cleanup runs; null while the cleanup job is switched off. */
  cleanupAt: Date | null;
  /** True when a confirmation was sent but the change or the number is no longer the same. */
  stale: boolean;
  teamName: string;
  token: string;
};

export type SetTeamRetentionValue = {
  retentionDays: number | null;
  /** Present when nothing was saved: the change needs this confirmation first. */
  confirmation?: RetentionConfirmation;
};

/** The next scheduled run of `sweep-retention`, or null while it is disabled or never seeded. */
async function nextCleanupAt(tx: Tx, now: Date): Promise<Date | null> {
  const cfg = await tx.jobConfig.findUnique({ where: { jobName: 'sweep-retention' } });
  if (!cfg?.enabled) {
    return null;
  }
  const next = new Date(now);
  next.setUTCHours(cfg.runHourUtc, cfg.runMinuteUtc, 0, 0);
  if (next <= now) {
    next.setUTCDate(next.getUTCDate() + 1);
  }
  return next;
}

async function countExpired(
  tx: Tx,
  opts: Parameters<typeof expiredTranscriptsSql>[0],
): Promise<number> {
  const [row] = await tx.$queryRaw<{ n: bigint | number }[]>(
    Prisma.sql`SELECT COUNT(*) AS n ${expiredTranscriptsSql(opts)}`,
  );
  return Number(row?.n ?? 0);
}

export type RetentionImpact = {
  /** When the next cleanup runs; null while the cleanup job is switched off. */
  cleanupAt: Date | null;
  /** Stored transcripts it deletes from this team once the change is saved. */
  count: number;
  /** What it deletes if nothing changes. */
  current: number;
  teamName: string;
};

/** What a new override would delete, or null for an unknown team. */
export async function retentionImpact(
  tx: Tx,
  now: Date,
  input: { defaultDays: number; maxDays: number; retentionDays: number | null; teamId: string },
): Promise<RetentionImpact | null> {
  const team = await tx.team.findUnique({
    select: { name: true, retentionDays: true },
    where: { id: input.teamId },
  });
  if (!team) {
    return null;
  }
  const cleanupAt = await nextCleanupAt(tx, now);
  const countAt = (days: number | null) =>
    countExpired(tx, {
      at: cleanupAt ?? now,
      defaultDays: input.defaultDays,
      maxDays: input.maxDays,
      team: { days, id: input.teamId },
    });
  return {
    cleanupAt,
    count: await countAt(input.retentionDays),
    current: await countAt(team.retentionDays),
    teamName: team.name,
  };
}

/** Null when the change deletes nothing extra, or is already confirmed. */
async function neededConfirmation(
  tx: Tx,
  now: Date,
  input: SetTeamRetentionInput,
  guard: NonNullable<SetTeamRetentionInput['guard']>,
): Promise<RetentionConfirmation | null> {
  const impact = await retentionImpact(tx, now, {
    defaultDays: guard.defaultDays,
    maxDays: guard.maxDays,
    retentionDays: input.retentionDays,
    teamId: input.teamId,
  });
  if (!impact) {
    return null;
  }
  const { cleanupAt, count, current, teamName } = impact;
  const token = `${input.retentionDays ?? 'default'}:${count}`;
  if (count <= current || guard.confirm === token) {
    return null;
  }
  return { cleanupAt, count, stale: guard.confirm !== undefined, teamName, token };
}

/**
 * Set or clear a team's transcript-retention override (P9-004). The stored value
 * is the admin's literal intent (the sweep job clamps to the org maximum); only
 * `policy.minRetentionDays` is enforced here (1 on web, 30 on mcp).
 */
export async function setTeamRetention(
  ctx: ActionCtx,
  input: SetTeamRetentionInput,
): Promise<ActionOutcome<SetTeamRetentionValue>> {
  if (!input.teamId) {
    return actionFail('invalid_input', 'Missing team.');
  }
  const { retentionDays } = input;
  const min = ctx.policy.minRetentionDays;
  if (retentionDays !== null && (!Number.isInteger(retentionDays) || retentionDays < min)) {
    return actionFail(
      'invalid_input',
      `Retention must be a whole number of days (${min} or more).`,
    );
  }
  return inTransaction(ctx, async (tx) => {
    await lockActor(tx, ctx, 'admin');
    if (input.guard) {
      const confirmation = await neededConfirmation(tx, ctx.now(), input, input.guard);
      if (confirmation) {
        return actionOk({ confirmation, retentionDays });
      }
    }
    const before = await tx.team.findUnique({
      select: { retentionDays: true },
      where: { id: input.teamId },
    });
    const { count } = await tx.team.updateMany({
      data: { retentionDays },
      where: { id: input.teamId },
    });
    if (count === 0) {
      return actionFail('conflict', 'Team not found — refresh and try again.');
    }
    await auditInTx(
      tx,
      {
        action: 'RETENTION_OVERRIDE_CHANGED',
        actorUserId: ctx.actor.userId,
        justification: `${
          retentionDays === null
            ? 'Cleared retention override (revert to global default)'
            : `Set retention override to ${retentionDays} ${retentionDays === 1 ? 'day' : 'days'}`
        } (was ${before?.retentionDays ?? 'the global default'})`,
        targetTeamId: input.teamId,
      },
      ctx.meta,
      ctx.actor.channel,
    );
    return actionOk({ retentionDays });
  });
}
