import { personLabel } from '@ai-agents-observability/access';
import { isUuid, type ToolFacts } from '@ai-agents-observability/schemas';

import {
  asUntrusted,
  type DiffEntry,
  type DiffValue,
  McpToolError,
  type ToolCtx,
} from '../registry';

/** Ids that reach a `@db.Uuid` column must be uuids, or Prisma throws instead of "not found". */
export { isUuid };

export const notFound = (): McpToolError =>
  new McpToolError('not_found', 'Not found. Take the id or name from admin_get_settings.');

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
 * (`classifyAlertMutation` / `classifyJobMutation`). A tier-2 classification needs BOTH the
 * `admin:privilege` scope and a consumed confirmation that was itself tier 2 (a web
 * approval was recorded); otherwise the tier decided at preview time was wrong. Throwing
 * rolls the whole transaction back (confirmation consumption and audit row too).
 * Checking the consumed approval, not just the scope, is review F5: a token holding the
 * scope could otherwise consume an unapproved tier-1 confirmation for a tier-2 change.
 */
export function assertTierHeld(
  ctx: Pick<ToolCtx, 'principal' | 'consumedTier'>,
  tier: 1 | 2,
): void {
  if (tier === 2 && !ctx.principal.channel.scopes.has('admin:privilege')) {
    throw new McpToolError(
      'forbidden',
      'This change needs the admin:privilege permission. Reconnect and tick it on the consent page.',
    );
  }
  if (tier === 2 && ctx.consumedTier !== 2) {
    throw new McpToolError(
      'approval_required',
      'This change needs approval in the web app. Preview it again to get an approval_url.',
    );
  }
}

export const iso = (d: Date | null | undefined): string | null => (d ? d.toISOString() : null);

/** A string in a preview diff is recorded or operator-typed text: always fenced. */
export function text(value: string | null | undefined): DiffValue {
  return value === null || value === undefined ? null : asUntrusted(value);
}

/**
 * A person in an approval. A login is unique; a display name is whatever its owner typed, so
 * the email goes with it.
 */
export function personForApproval(u: {
  displayName: string | null;
  email: string | null;
  githubLogin: string | null;
}): string {
  const label = personLabel(u);
  return u.githubLogin || !u.email || label === u.email ? label : `${label}, ${u.email}`;
}

export function entry(field: string, before: DiffValue, after: DiffValue): DiffEntry {
  return { after, before, field };
}

/** A bounded, readable list for a diff cell. */
export function listText(values: readonly string[], max = 400): DiffValue {
  const joined = values.join(', ');
  return asUntrusted(joined.length <= max ? joined : `${joined.slice(0, max)}...`);
}

/**
 * Describe an alert channel target for an approval (review F3). The approver must be able
 * to tell the org's own sink from an attacker's, so this keeps everything that identifies
 * the destination and masks only the secret tail:
 *  - email: the full address;
 *  - Slack / webhook: `scheme://host/path` with the LAST path segment (the secret token)
 *    reduced to its first 2 characters, plus a stable fingerprint (first 8 hex of the
 *    SHA-256 of the full normalised URL) so two different webhooks never look identical.
 */
export async function describeTarget(channelType: string, target: string | null): Promise<string> {
  if (target === null) {
    return '(none)';
  }
  if (channelType === 'email') {
    return target;
  }
  let url: URL;
  try {
    url = new URL(target);
  } catch {
    return '(unparseable)';
  }
  const segments = url.pathname.split('/');
  const last = segments.length > 1 ? (segments[segments.length - 1] ?? '') : '';
  if (last.length > 0) {
    segments[segments.length - 1] =
      `${last.slice(0, 2)}${'*'.repeat(Math.max(0, Math.min(last.length - 2, 8)))}`;
  }
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(url.toString()));
  const hex = [...new Uint8Array(digest)]
    .slice(0, 4)
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
  return `${url.protocol}//${url.host}${segments.join('/')} [fingerprint ${hex}]`;
}

/** Mask an alert channel target for READS (settings listing): Slack/webhook -> host only; email -> domain only. */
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

export type LockableTable = 'access_grants' | 'alert_rules' | 'alert_channel_config' | 'job_config';

/**
 * Lock the rows a before-image covers (`SELECT ... FOR UPDATE`) while applying a confirmed
 * write, so a concurrent writer cannot change them between the before-image read and the
 * domain update (review F11, DESIGN 4.3 "rows locked"). A no-op outside the write
 * transaction (previews read unlocked) and on a client without raw queries (unit fakes).
 * Table names come from this fixed union, never from input; ids are bound parameters.
 */
export async function lockRows(
  ctx: Pick<ToolCtx, 'db' | 'inTx'>,
  table: LockableTable,
  ids: readonly string[],
): Promise<void> {
  if (!ctx.inTx || ids.length === 0 || typeof ctx.db.$queryRaw !== 'function') {
    return;
  }
  const list = [...ids];
  switch (table) {
    case 'access_grants':
      await ctx.db
        .$queryRaw`SELECT id FROM access_grants WHERE id = ANY(${list}::uuid[]) ORDER BY id FOR UPDATE`;
      return;
    case 'alert_rules':
      await ctx.db
        .$queryRaw`SELECT id FROM alert_rules WHERE id = ANY(${list}::uuid[]) ORDER BY id FOR UPDATE`;
      return;
    case 'alert_channel_config':
      await ctx.db
        .$queryRaw`SELECT id FROM alert_channel_config WHERE id = ANY(${list}::uuid[]) ORDER BY id FOR UPDATE`;
      return;
    case 'job_config':
      await ctx.db
        .$queryRaw`SELECT job_name FROM job_config WHERE job_name = ANY(${list}::text[]) ORDER BY job_name FOR UPDATE`;
      return;
  }
}
