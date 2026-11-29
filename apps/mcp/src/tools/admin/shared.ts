import type { ToolFacts } from '@ai-agents-observability/schemas';

import {
  asUntrusted,
  type DiffEntry,
  type DiffValue,
  McpToolError,
  type ToolCtx,
} from '../registry';

/** Ids that reach a `@db.Uuid` column must be uuids, or Prisma throws instead of "not found". */
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isUuid(id: string): boolean {
  return UUID_RE.test(id);
}

export const notFound = (): McpToolError => new McpToolError('not_found', 'Not found.');

/** Returns the id when it is a uuid; throws `not_found` otherwise (no oracle about format). */
export function uuidOrNotFound(id: string): string {
  if (!isUuid(id)) {
    throw notFound();
  }
  return id;
}

/** The org role the principal held when the token was verified (re-read in the write tx). */
export function isOrgAdminPrincipal(ctx: Pick<ToolCtx, 'principal'>): boolean {
  return ctx.principal.orgRole === 'ORG_ADMIN';
}

/**
 * Facts for a caller who is not an ORG_ADMIN. Facts are resolved BEFORE the role predicate,
 * so a non-admin must not cause target lookups (no existence oracle); the role check then
 * refuses the call regardless of which scopes these facts select.
 */
export const NON_ADMIN_FACTS: ToolFacts = { raisesThreshold: false, securityRule: false };

/** The envelope every confirmed write returns. */
export function applied<T>(ctx: Pick<ToolCtx, 'auditLogId'>, result: T) {
  return { audit_log_id: ctx.auditLogId(), result, status: 'applied' as const };
}

/**
 * Defence in depth: the domain function classifies the mutation it just performed
 * (`classifyAlertMutation` / `classifyJobMutation`). A tier-2 classification without the
 * `admin:privilege` scope on the token means the tier decided at preview time was wrong;
 * throwing rolls the whole transaction back (confirmation consumption and audit row too).
 */
export function assertTierHeld(ctx: Pick<ToolCtx, 'principal'>, tier: 1 | 2): void {
  if (tier === 2 && !ctx.principal.channel.scopes.has('admin:privilege')) {
    throw new McpToolError('forbidden', 'This change needs step-up approval.');
  }
}

export const iso = (d: Date | null | undefined): string | null => (d ? d.toISOString() : null);

/** A string in a preview diff is recorded or operator-typed text: always fenced. */
export function text(value: string | null | undefined): DiffValue {
  return value === null || value === undefined ? null : asUntrusted(value);
}

export function entry(field: string, before: DiffValue, after: DiffValue): DiffEntry {
  return { after, before, field };
}

/** A bounded, readable list for a diff cell. */
export function listText(values: readonly string[], max = 400): DiffValue {
  const joined = values.join(', ');
  return asUntrusted(joined.length <= max ? joined : `${joined.slice(0, max)}...`);
}

/** Mask an alert channel target: Slack/webhook -> host only; email -> domain only. */
export function maskTarget(channelType: string, target: string | null): string {
  if (target === null) {
    return '(none)';
  }
  if (channelType === 'email') {
    const at = target.lastIndexOf('@');
    return at >= 0 ? `*@${target.slice(at + 1)}` : '(unparseable)';
  }
  try {
    return new URL(target).host || '(unparseable)';
  } catch {
    return '(unparseable)';
  }
}
