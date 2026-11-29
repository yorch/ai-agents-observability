import type { Channel, RequestMeta } from '@ai-agents-observability/access';
import type { PrismaClient } from '@ai-agents-observability/db';

/** Id only: NO role is carried into a write, it is re-read inside the transaction (F8). */
export type ActorRef = { userId: string; channel: Channel };

export type AlertSink = 'email' | 'slack_webhook' | 'webhook';

export type ActionPolicy = {
  /** Fixed false on both channels (user decision); the field exists so tests can assert it. */
  allowSelfApproval: false;
  maxGrantHours: number;
  minRetentionDays: number;
  allowedAlertSinks: readonly AlertSink[];
  allowOrgAdminPromotion: boolean;
  /** false on both channels (F15); see packages/access `decideTeamRoleChange`. */
  allowSelfRoleChange: boolean;
  securityRuleChangesNeedTier2: boolean;
};

export type ActionCtx = {
  /** Guarded (interactive-only) client. */
  db: PrismaClient;
  /** Unguarded client for owner checks that must see CI/eval runs; the reason is mandatory. */
  allRunsDb(reason: string): PrismaClient;
  actor: ActorRef;
  /** Request metadata for audit rows (ip, user agent, request id). */
  meta: RequestMeta;
  now: () => Date;
  policy: ActionPolicy;
};

/** `'web' | 'mcp'` view of the channel, for logging and error mapping. */
export function channelKind(ctx: Pick<ActionCtx, 'actor'>): 'web' | 'mcp' {
  return ctx.actor.channel.kind;
}

/** The mcp client id, when the actor came in over mcp. */
export function clientId(ctx: Pick<ActionCtx, 'actor'>): string | undefined {
  return ctx.actor.channel.kind === 'mcp' ? ctx.actor.channel.clientId : undefined;
}

/**
 * Web policy: today's behaviour plus the two binding user decisions
 * (self-approval refused, self role change refused). mcp builds its own with
 * `allowOrgAdminPromotion: false` and a 30-day retention floor.
 */
export function webActionPolicy(): ActionPolicy {
  return {
    allowedAlertSinks: ['email', 'slack_webhook', 'webhook'],
    allowOrgAdminPromotion: true,
    allowSelfApproval: false,
    allowSelfRoleChange: false,
    maxGrantHours: 720,
    minRetentionDays: 1,
    securityRuleChangesNeedTier2: false,
  };
}
