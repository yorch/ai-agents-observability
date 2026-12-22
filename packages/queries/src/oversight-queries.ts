import type { Prisma } from '@ai-agents-observability/db';
import {
  AUTONOMY_RANK,
  isLowOversightMode,
  type PermissionMode,
} from '@ai-agents-observability/schemas';
import { getPrisma } from './db';
import { groupIsShown, type Held, held, holdBack, peopleIn, shownRows } from './small-groups';

// Human-in-the-loop "Oversight & Autonomy" summary (R4/R5). Built from the
// session-level signals captured in R1–R3: autonomy mode mix, approval friction,
// notification volume, and human response latency — plus a rubber-stamp / over-
// trust assessment (R5).

export type ModeMixEntry = { count: number; mode: string };

export type OversightSummary = {
  avgResponseMs: number | null;
  denyRate: number;
  interruptCount: number;
  /** Null: hidden, because the modes it adds up include one or two developers' sessions. */
  lowOversightShare: number | null;
  modeMix: Held<ModeMixEntry>;
  notificationCount: number;
  permissionDenyCount: number;
  permissionPromptCount: number;
  responseSampleCount: number;
  // R5: over-trust / rubber-stamp signal — high autonomy with vanishing scrutiny.
  rubberStamp: boolean;
  toolCallCount: number;
  totalSessions: number;
};

// Minimum sessions before the rubber-stamp signal is meaningful (avoids flagging
// a couple of bypass-mode sessions). Mirrors the alert engine's min-volume guard.
const RUBBER_STAMP_MIN_SESSIONS = 10;
// Below this mean human response time (ms) at blocking prompts, "review" looks
// reflexive rather than considered.
const RUBBER_STAMP_FAST_RESPONSE_MS = 2000;

function orderByAutonomy(mix: ModeMixEntry[]): ModeMixEntry[] {
  // Use the canonical AUTONOMY_RANK (single source of truth) — not array order.
  return [...mix].sort(
    (a, b) =>
      (AUTONOMY_RANK[a.mode as PermissionMode] ?? 99) -
      (AUTONOMY_RANK[b.mode as PermissionMode] ?? 99),
  );
}

async function oversightForWhere(input: Prisma.SessionWhereInput): Promise<OversightSummary> {
  const prisma = getPrisma();
  // Oversight is a claim about how much scrutiny *humans* applied. An unattended
  // CI run has no prompts to answer and no interrupts to make, so counting it
  // would drive lowOversightShare and the rubber-stamp signal on its own. Applied
  // here rather than at each of the three call sites so no scope can forget it.
  const where: Prisma.SessionWhereInput = { ...input, runKind: 'INTERACTIVE' };
  const [groups, agg, total] = await Promise.all([
    prisma.session.groupBy({ _count: { _all: true }, by: ['mode'], where }),
    prisma.session.aggregate({
      _sum: {
        interruptCount: true,
        notificationCount: true,
        permissionDenyCount: true,
        permissionPromptCount: true,
        responseSampleCount: true,
        toolCallCount: true,
        totalResponseMs: true,
      },
      where,
    }),
    prisma.session.count({ where }),
  ]);

  const modeMix = orderByAutonomy(
    groups
      .filter((g) => g.mode != null)
      .map((g) => ({ count: g._count._all, mode: g.mode as string })),
  );

  const lowOversightSessions = modeMix
    .filter((m) => isLowOversightMode(m.mode))
    .reduce((sum, m) => sum + m.count, 0);
  const lowOversightShare = total > 0 ? lowOversightSessions / total : 0;

  const toolCallCount = agg._sum.toolCallCount ?? 0;
  const permissionDenyCount = agg._sum.permissionDenyCount ?? 0;
  const denyRate = toolCallCount > 0 ? permissionDenyCount / toolCallCount : 0;

  const responseSampleCount = agg._sum.responseSampleCount ?? 0;
  const totalResponseMs = Number(agg._sum.totalResponseMs ?? 0n);
  const avgResponseMs = responseSampleCount > 0 ? totalResponseMs / responseSampleCount : null;

  const rubberStamp =
    total >= RUBBER_STAMP_MIN_SESSIONS &&
    lowOversightShare >= 0.5 &&
    denyRate < 0.01 &&
    avgResponseMs !== null &&
    avgResponseMs < RUBBER_STAMP_FAST_RESPONSE_MS;

  return {
    avgResponseMs,
    denyRate,
    interruptCount: agg._sum.interruptCount ?? 0,
    lowOversightShare,
    modeMix: held(modeMix),
    notificationCount: agg._sum.notificationCount ?? 0,
    permissionDenyCount,
    permissionPromptCount: agg._sum.permissionPromptCount ?? 0,
    responseSampleCount,
    rubberStamp,
    toolCallCount,
    totalSessions: total,
  };
}

/** Per-user oversight summary for the "My Agents" trust-anchor view. */
export function getUserOversight(userId: string, since: Date): Promise<OversightSummary> {
  return oversightForWhere({ startedAt: { gte: since }, userId });
}

/**
 * Team-scoped oversight summary over the already visibility-resolved team member
 * ids (callers pass `visibleIds` from resolveTeamVisibility). An empty list yields
 * an all-zero summary (Prisma `in: []` matches nothing).
 */
export function getTeamOversight(userIds: string[], since: Date): Promise<OversightSummary> {
  return oversightForWhere({ startedAt: { gte: since }, userId: { in: userIds } });
}

/**
 * Org-wide oversight summary, visibility-scoped: only users who share metadata
 * with the org contribute (conservative default true when no policy row exists),
 * matching the alert engine and org dashboards.
 */
export async function getOrgOversight(
  since: Date,
  canViewIndividuals: boolean,
): Promise<OversightSummary> {
  const where: Prisma.SessionWhereInput = {
    runKind: 'INTERACTIVE',
    startedAt: { gte: since },
    user: {
      deactivatedAt: null,
      OR: [{ visibilityPolicy: { shareMetadataWithOrg: true } }, { visibilityPolicy: null }],
    },
  };
  const [summary, byUser] = await Promise.all([
    oversightForWhere(where),
    getPrisma().session.groupBy({ by: ['mode', 'userId'], where }),
  ]);
  const usersOf = (mode: string | null) =>
    byUser.filter((g) => g.mode === mode).map((g) => g.userId);
  const mix = [
    ...shownRows(summary.modeMix).map((m) => ({ ...m, user_ids: usersOf(m.mode) })),
    // Sessions without a mode are part of the total the panel shows.
    { count: 0, mode: null, user_ids: usersOf(null) },
  ];
  const modeMix = holdBack(
    mix,
    canViewIndividuals,
    ({ count, mode }) => ({ count, mode: mode ?? '' }),
    {
      isRest: (m) => m.mode === null,
      name: (m) => m.mode ?? '',
    },
  );
  // The share of low-oversight modes minus the visible ones is the hidden ones.
  const visible = new Set(shownRows(modeMix).map((m) => m.mode));
  const hiddenLow = mix.filter(
    (m) => m.mode !== null && isLowOversightMode(m.mode) && !visible.has(m.mode),
  );
  const lowIsShown = groupIsShown(peopleIn(hiddenLow).size, canViewIndividuals);
  return {
    ...summary,
    lowOversightShare: lowIsShown ? summary.lowOversightShare : null,
    modeMix,
    // It says that most sessions ran unchecked, which is that share again.
    rubberStamp: lowIsShown && summary.rubberStamp,
  };
}
