import {
  BUDGET_THRESHOLD_WINDOW_DAYS,
  BudgetThresholdParamsSchema,
} from '@ai-agents-observability/schemas';

import { type AlertTargetOptions, type AlertTargetType, validateAlertTarget } from './alert-target';
import type { ActionCtx } from './ctx';
import { ActionFailure, type ActionOutcome, actionFail } from './errors';
import { adminWrite, auditAdmin, precheckLiveOrgAdmin, type Tx } from './live-admin';

/**
 * Alert rule / channel / firing writes (M10b, E8). Every function:
 *  - re-reads the actor's role INSIDE the write transaction (`adminWrite`);
 *  - writes its audit row in the same transaction (rolls back together);
 *  - returns a typed {@link ActionOutcome}; the web adapter maps it back to the
 *    legacy `ActionResult` and keeps the messages below verbatim.
 *
 * Audit rows never carry secrets: a webhook / Slack URL is recorded as its host
 * only (the path of a Slack webhook IS the credential).
 */

// ---------------------------------------------------------------------------
// Security rules and tiering (F18)
// ---------------------------------------------------------------------------

/** Rule types that are security controls. Disabling/silencing/loosening them is tier 2. */
export const SECURITY_RULE_TYPES = [
  'secret_exposure',
  'mcp_token_reuse',
  'mcp_stepup_denied_burst',
] as const;

export function isSecurityRuleType(ruleType: string): boolean {
  return (SECURITY_RULE_TYPES as readonly string[]).includes(ruleType);
}

/** Allowed silence windows (hours). Bounds the dropdown and rejects arbitrary input. */
export const SILENCE_HOURS: ReadonlySet<number> = new Set([1, 4, 24, 72]);

export type AlertMutation =
  | { kind: 'rule_enable'; ruleType: string; enabled: boolean }
  | { kind: 'rule_silence'; ruleType: string }
  | { kind: 'rule_unsilence'; ruleType: string }
  | { kind: 'rule_params'; ruleType: string; before: unknown; after: unknown }
  | { kind: 'alert_acknowledge'; ruleType?: string | undefined }
  | { kind: 'channel_add' }
  | { kind: 'channel_update_target' }
  | { kind: 'channel_enable' }
  | { kind: 'channel_disable' }
  | { kind: 'channel_delete' };

const THRESHOLD_KEYS = ['threshold', 'thresholdUsd', 'criticalThreshold', 'budgetUsd'] as const;

/**
 * Whether `after` loosens `before`: any threshold-like key got larger, was
 * removed (falls back to a default that may be higher), or is not comparable.
 * Fails toward "raised" so the classifier errs to tier 2.
 */
export function isThresholdRaise(before: unknown, after: unknown): boolean {
  const b = (before && typeof before === 'object' ? before : {}) as Record<string, unknown>;
  const a = (after && typeof after === 'object' ? after : {}) as Record<string, unknown>;
  for (const key of THRESHOLD_KEYS) {
    const bv = b[key];
    const av = a[key];
    if (bv === undefined && av === undefined) {
      continue;
    }
    const bn = Number(bv);
    const an = Number(av);
    if (av === undefined || bv === undefined || !Number.isFinite(an) || !Number.isFinite(bn)) {
      return true;
    }
    if (an > bn) {
      return true;
    }
  }
  // A shorter window (or a removed one, which falls back to the default) makes a budget
  // fire later or less often: loosening, same as a larger threshold.
  const bw = b.windowDays === undefined ? BUDGET_THRESHOLD_WINDOW_DAYS : Number(b.windowDays);
  const aw = a.windowDays === undefined ? undefined : Number(a.windowDays);
  if (a.windowDays !== undefined || b.windowDays !== undefined) {
    if (aw === undefined || !Number.isFinite(aw) || !Number.isFinite(bw)) {
      return true;
    }
    if (aw < bw) {
      return true;
    }
  }
  return false;
}

/**
 * The approval tier a mutation needs on mcp (1 = confirm token, 2 = web
 * approval + `admin:privilege`). Pure; the mcp layer calls it from `tierFor`
 * after reading the target row. Web is not tier-gated (an org admin is
 * present), but the same value is returned from each write for parity.
 *
 *  - disabling, silencing, or raising the thresholds of a SECURITY rule: 2
 *  - adding, re-targeting, enabling, disabling or deleting a notification
 *    channel: 2 (a sink is an exfiltration path; disabling every sink switches
 *    alerting off, which is the same outcome as silencing a security rule)
 *  - acknowledging an event of a security rule (or of an unknown rule): 2
 *  - everything else (enabling a rule, unsilencing, acknowledging a
 *    non-security event, changing a non-security rule): 1
 */
export function classifyAlertMutation(m: AlertMutation): 1 | 2 {
  switch (m.kind) {
    case 'rule_enable':
      return !m.enabled && isSecurityRuleType(m.ruleType) ? 2 : 1;
    case 'rule_silence':
      return isSecurityRuleType(m.ruleType) ? 2 : 1;
    case 'rule_params':
      return isSecurityRuleType(m.ruleType) && isThresholdRaise(m.before, m.after) ? 2 : 1;
    case 'channel_add':
    case 'channel_update_target':
    case 'channel_enable':
    case 'channel_delete':
    case 'channel_disable':
      return 2;
    case 'alert_acknowledge':
      // Fail closed: an event whose rule type is unknown is treated as a security one.
      return m.ruleType === undefined || isSecurityRuleType(m.ruleType) ? 2 : 1;
    case 'rule_unsilence':
      return 1;
  }
}

// ---------------------------------------------------------------------------
// Redacted descriptions (no secrets in audit rows)
// ---------------------------------------------------------------------------

const CHANNEL_TYPES: ReadonlySet<string> = new Set(['webhook', 'slack_webhook', 'email']);

function configKey(type: AlertTargetType): 'url' | 'webhookUrl' | 'to' {
  return type === 'webhook' ? 'url' : type === 'slack_webhook' ? 'webhookUrl' : 'to';
}

/** The stored target of a channel, whatever its type. */
export function channelTarget(channelType: string, config: unknown): string | null {
  if (!CHANNEL_TYPES.has(channelType) || !config || typeof config !== 'object') {
    return null;
  }
  const v = (config as Record<string, unknown>)[configKey(channelType as AlertTargetType)];
  return typeof v === 'string' ? v : null;
}

/** `webhook`/`slack_webhook` -> `host` only (never path or query); `email` -> the address. */
export function redactChannelTarget(channelType: string, target: string | null): string {
  if (target === null) {
    return '(none)';
  }
  if (channelType === 'email') {
    return target;
  }
  try {
    return new URL(target).host || '(unparseable)';
  } catch {
    return '(unparseable)';
  }
}

function describeChannel(id: string, channelType: string, config: unknown): string {
  return `channel ${id} ${channelType} -> ${redactChannelTarget(channelType, channelTarget(channelType, config))}`;
}

function configFor(type: AlertTargetType, target: string): Record<string, string> {
  return { [configKey(type)]: target };
}

// ---------------------------------------------------------------------------
// Shared helpers
// ---------------------------------------------------------------------------

export type AlertWriteValue = { message: string; tier: 1 | 2 };

function fail(code: ActionFailure['code'], message: string): never {
  throw new ActionFailure(code, message);
}

function failureOrThrow(err: unknown): { ok: false; code: ActionFailure['code']; message: string } {
  if (err instanceof ActionFailure) {
    return actionFail(err.code, err.message);
  }
  throw err;
}

const RULE_NOT_FOUND = 'Rule not found — refresh and try again.';
const CHANNEL_NOT_FOUND = 'Channel not found — refresh and try again.';
const MISSING_RULE = 'Missing rule id — refresh and try again.';
const MISSING_CHANNEL = 'Missing channel id — refresh and try again.';

async function loadRule(tx: Tx, id: string) {
  const rule = await tx.alertRule.findUnique({ where: { id } });
  return rule ?? fail('not_found', RULE_NOT_FOUND);
}

function ruleLabel(r: { id: string; name: string; ruleType: string }): string {
  return `rule ${r.id} "${r.name}" (${r.ruleType})`;
}

// ---------------------------------------------------------------------------
// Rules
// ---------------------------------------------------------------------------

export async function setRuleEnabled(
  ctx: ActionCtx,
  input: { ruleId: string; enabled: boolean },
): Promise<ActionOutcome<AlertWriteValue>> {
  if (!input.ruleId) {
    return actionFail('invalid_input', MISSING_RULE);
  }
  return adminWrite(ctx, async (tx) => {
    const rule = await loadRule(tx, input.ruleId);
    await tx.alertRule.update({ data: { enabled: input.enabled }, where: { id: rule.id } });
    await auditAdmin(
      tx,
      ctx,
      'ALERT_RULE_CHANGED',
      `${ruleLabel(rule)} enabled ${rule.enabled} -> ${input.enabled}`,
    );
    return {
      message: 'Rule updated.',
      tier: classifyAlertMutation({
        enabled: input.enabled,
        kind: 'rule_enable',
        ruleType: rule.ruleType,
      }),
    };
  });
}

/**
 * Set the spend budget for a `budget_threshold` rule, validated through the
 * shared schema so the write matches exactly what the evaluator reads.
 * Behaviour change: refuses any other rule type (it used to overwrite the
 * params of whatever id it was given).
 */
export async function updateBudgetThreshold(
  ctx: ActionCtx,
  input: { ruleId: string; budgetUsd: unknown; windowDays: unknown },
): Promise<ActionOutcome<AlertWriteValue>> {
  if (!input.ruleId) {
    return actionFail('invalid_input', MISSING_RULE);
  }
  const parsed = BudgetThresholdParamsSchema.safeParse({
    budgetUsd: input.budgetUsd,
    windowDays: input.windowDays,
  });
  if (!parsed.success) {
    return actionFail(
      'invalid_input',
      'Budget must be a positive amount and window a whole number of days.',
    );
  }
  return adminWrite(ctx, async (tx) => {
    const rule = await loadRule(tx, input.ruleId);
    if (rule.ruleType !== 'budget_threshold') {
      return fail('invalid_input', 'This rule does not take a budget.');
    }
    await tx.alertRule.update({ data: { params: parsed.data }, where: { id: rule.id } });
    await auditAdmin(
      tx,
      ctx,
      'ALERT_RULE_CHANGED',
      `${ruleLabel(rule)} params ${JSON.stringify(rule.params)} -> ${JSON.stringify(parsed.data)}`,
    );
    return {
      message: 'Threshold saved.',
      tier: classifyAlertMutation({
        after: parsed.data,
        before: rule.params,
        kind: 'rule_params',
        ruleType: rule.ruleType,
      }),
    };
  });
}

/** Set `params.threshold` (count-style rules such as `secret_exposure`), merging other params. */
export async function updateRuleThreshold(
  ctx: ActionCtx,
  input: { ruleId: string; threshold: number },
): Promise<ActionOutcome<AlertWriteValue>> {
  if (!input.ruleId) {
    return actionFail('invalid_input', MISSING_RULE);
  }
  if (!Number.isFinite(input.threshold) || input.threshold <= 0) {
    return actionFail('invalid_input', 'Threshold must be a positive number.');
  }
  return adminWrite(ctx, async (tx) => {
    const rule = await loadRule(tx, input.ruleId);
    if (rule.ruleType === 'budget_threshold') {
      return fail('invalid_input', 'Use the budget setting for this rule.');
    }
    const before = (rule.params && typeof rule.params === 'object' ? rule.params : {}) as Record<
      string,
      unknown
    >;
    const after = { ...before, threshold: input.threshold };
    await tx.alertRule.update({ data: { params: after as object }, where: { id: rule.id } });
    await auditAdmin(
      tx,
      ctx,
      'ALERT_RULE_CHANGED',
      `${ruleLabel(rule)} threshold ${String(before.threshold ?? '(default)')} -> ${input.threshold}`,
    );
    return {
      message: 'Threshold saved.',
      tier: classifyAlertMutation({ after, before, kind: 'rule_params', ruleType: rule.ruleType }),
    };
  });
}

/** R7: silence a rule for a bounded window: evaluated, but neither fires nor notifies. */
export async function silenceRule(
  ctx: ActionCtx,
  input: { ruleId: string; hours: number },
): Promise<ActionOutcome<AlertWriteValue>> {
  if (!input.ruleId) {
    return actionFail('invalid_input', MISSING_RULE);
  }
  if (!SILENCE_HOURS.has(input.hours)) {
    return actionFail('invalid_input', 'Choose a silence window from the list.');
  }
  return adminWrite(ctx, async (tx) => {
    const rule = await loadRule(tx, input.ruleId);
    const silencedUntil = new Date(ctx.now().getTime() + input.hours * 3_600_000);
    await tx.alertRule.update({ data: { silencedUntil }, where: { id: rule.id } });
    await auditAdmin(
      tx,
      ctx,
      'ALERT_SILENCED',
      `silenced ${input.hours}h: ${ruleLabel(rule)} until ${silencedUntil.toISOString()}`,
    );
    return {
      message: 'Rule silenced.',
      tier: classifyAlertMutation({ kind: 'rule_silence', ruleType: rule.ruleType }),
    };
  });
}

/** R7: lift a silence early. */
export async function unsilenceRule(
  ctx: ActionCtx,
  input: { ruleId: string },
): Promise<ActionOutcome<AlertWriteValue>> {
  if (!input.ruleId) {
    return actionFail('invalid_input', MISSING_RULE);
  }
  return adminWrite(ctx, async (tx) => {
    const rule = await loadRule(tx, input.ruleId);
    await tx.alertRule.update({ data: { silencedUntil: null }, where: { id: rule.id } });
    await auditAdmin(tx, ctx, 'ALERT_RULE_CHANGED', `${ruleLabel(rule)} silence cleared`);
    return {
      message: 'Silence cleared.',
      tier: classifyAlertMutation({ kind: 'rule_unsilence', ruleType: rule.ruleType }),
    };
  });
}

/** R7: acknowledge an open alert firing ("seen it"). Not the same as resolve. */
export async function acknowledgeAlert(
  ctx: ActionCtx,
  input: { alertId: string },
): Promise<ActionOutcome<AlertWriteValue>> {
  // Guard before BigInt(id): a non-numeric id would throw a SyntaxError.
  if (!/^\d+$/.test(input.alertId)) {
    return actionFail('invalid_input', 'Missing alert id — refresh and try again.');
  }
  return adminWrite(ctx, async (tx) => {
    const event = await tx.alertEvent.findUnique({
      select: { ruleId: true },
      where: { id: BigInt(input.alertId) },
    });
    const eventRule = event
      ? await tx.alertRule.findUnique({ select: { ruleType: true }, where: { id: event.ruleId } })
      : null;
    const { count } = await tx.alertEvent.updateMany({
      data: { acknowledgedAt: ctx.now(), acknowledgedByUserId: ctx.actor.userId },
      where: { acknowledgedAt: null, id: BigInt(input.alertId) },
    });
    if (count === 0) {
      return fail('not_found', 'Alert already acknowledged or not found — refresh and try again.');
    }
    await auditAdmin(tx, ctx, 'ALERT_ACKNOWLEDGED', `acknowledged alert ${input.alertId}`);
    return {
      message: 'Acknowledged.',
      tier: classifyAlertMutation({
        kind: 'alert_acknowledge',
        ruleType: eventRule?.ruleType,
      }),
    };
  });
}

// ---------------------------------------------------------------------------
// Channels
// ---------------------------------------------------------------------------

/** Policy gate: mcp's policy lists only the sinks it may use (no raw `webhook`). */
function assertSinkAllowed(ctx: Pick<ActionCtx, 'policy'>, type: AlertTargetType): void {
  if (!ctx.policy.allowedAlertSinks.includes(type)) {
    fail('policy_denied', `The ${type} channel type is not allowed here.`);
  }
}

async function validateTarget(
  type: AlertTargetType,
  target: string,
  opts: AlertTargetOptions,
): Promise<string> {
  const result = await validateAlertTarget(type, target, opts);
  if (!result.ok) {
    return fail('invalid_input', `Channel target rejected: ${result.reason}.`);
  }
  return result.value;
}

/**
 * Add a notification channel. The target passes `validateAlertTarget` first
 * (closes the SSRF finding); the validated, normalised value is what is stored.
 * The network lookup runs outside the write transaction.
 */
export async function addChannel(
  ctx: ActionCtx,
  input: { channelType: string; target: string },
  opts: AlertTargetOptions = {},
): Promise<ActionOutcome<AlertWriteValue & { channelId: string }>> {
  const target = input.target.trim();
  if (!CHANNEL_TYPES.has(input.channelType)) {
    return actionFail('invalid_input', 'Choose a valid channel type.');
  }
  if (!target) {
    return actionFail('invalid_input', 'Enter a target URL or email address.');
  }
  const type = input.channelType as AlertTargetType;
  try {
    // Refuse non-admins before any DNS lookup is made on their behalf.
    await precheckLiveOrgAdmin(ctx.db, ctx.actor.userId);
    assertSinkAllowed(ctx, type);
    const value = await validateTarget(type, target, opts);
    return await adminWrite(ctx, async (tx) => {
      const row = await tx.alertChannelConfig.create({
        data: { channelType: type, config: configFor(type, value), enabled: true },
      });
      await auditAdmin(
        tx,
        ctx,
        'ALERT_CHANNEL_CHANGED',
        `added ${describeChannel(row.id, type, row.config)} (enabled)`,
      );
      return {
        channelId: row.id,
        message: 'Channel added.',
        tier: classifyAlertMutation({ kind: 'channel_add' }),
      };
    });
  } catch (err) {
    return failureOrThrow(err);
  }
}

/** Change a channel's target. Same validation as {@link addChannel}; the type is fixed. */
export async function updateChannel(
  ctx: ActionCtx,
  input: { channelId: string; target: string },
  opts: AlertTargetOptions = {},
): Promise<ActionOutcome<AlertWriteValue>> {
  if (!input.channelId) {
    return actionFail('invalid_input', MISSING_CHANNEL);
  }
  const target = input.target.trim();
  if (!target) {
    return actionFail('invalid_input', 'Enter a target URL or email address.');
  }
  try {
    await precheckLiveOrgAdmin(ctx.db, ctx.actor.userId);
    const existing = await ctx.db.alertChannelConfig.findUnique({ where: { id: input.channelId } });
    if (!existing) {
      return fail('not_found', CHANNEL_NOT_FOUND);
    }
    if (!CHANNEL_TYPES.has(existing.channelType)) {
      return fail('invalid_input', 'Choose a valid channel type.');
    }
    const type = existing.channelType as AlertTargetType;
    assertSinkAllowed(ctx, type);
    const value = await validateTarget(type, target, opts);
    return await adminWrite(ctx, async (tx) => {
      const current = await tx.alertChannelConfig.findUnique({ where: { id: existing.id } });
      if (!current) {
        return fail('not_found', CHANNEL_NOT_FOUND);
      }
      if (current.channelType !== existing.channelType) {
        return fail('conflict', 'Channel changed while saving — refresh and try again.');
      }
      await tx.alertChannelConfig.update({
        data: { config: configFor(type, value) },
        where: { id: current.id },
      });
      await auditAdmin(
        tx,
        ctx,
        'ALERT_CHANNEL_CHANGED',
        `${describeChannel(current.id, type, current.config)} retargeted to ${redactChannelTarget(type, value)}`,
      );
      return {
        message: 'Channel updated.',
        tier: classifyAlertMutation({ kind: 'channel_update_target' }),
      };
    });
  } catch (err) {
    return failureOrThrow(err);
  }
}

/**
 * Enable or disable a channel. ENABLING re-validates the stored target: a
 * legacy channel saved before validation existed must not be re-armed.
 */
export async function setChannelEnabled(
  ctx: ActionCtx,
  input: { channelId: string; enabled: boolean },
  opts: AlertTargetOptions = {},
): Promise<ActionOutcome<AlertWriteValue>> {
  if (!input.channelId) {
    return actionFail('invalid_input', MISSING_CHANNEL);
  }
  try {
    await precheckLiveOrgAdmin(ctx.db, ctx.actor.userId);
    const existing = await ctx.db.alertChannelConfig.findUnique({ where: { id: input.channelId } });
    if (!existing) {
      return fail('not_found', CHANNEL_NOT_FOUND);
    }
    let validatedTarget: string | null = null;
    if (input.enabled) {
      if (!CHANNEL_TYPES.has(existing.channelType)) {
        return fail('invalid_input', 'Choose a valid channel type.');
      }
      const type = existing.channelType as AlertTargetType;
      assertSinkAllowed(ctx, type);
      const stored = channelTarget(type, existing.config);
      if (stored === null) {
        return fail('invalid_input', 'Channel target rejected: no target is stored.');
      }
      await validateTarget(type, stored, opts);
      validatedTarget = stored;
    }
    return await adminWrite(ctx, async (tx) => {
      const current = await tx.alertChannelConfig.findUnique({ where: { id: existing.id } });
      if (!current) {
        return fail('not_found', CHANNEL_NOT_FOUND);
      }
      if (
        validatedTarget !== null &&
        channelTarget(current.channelType, current.config) !== validatedTarget
      ) {
        return fail('conflict', 'Channel changed while saving — refresh and try again.');
      }
      await tx.alertChannelConfig.update({
        data: { enabled: input.enabled },
        where: { id: current.id },
      });
      await auditAdmin(
        tx,
        ctx,
        'ALERT_CHANNEL_CHANGED',
        `${describeChannel(current.id, current.channelType, current.config)} enabled ${current.enabled} -> ${input.enabled}`,
      );
      return {
        message: 'Channel updated.',
        tier: classifyAlertMutation({ kind: input.enabled ? 'channel_enable' : 'channel_disable' }),
      };
    });
  } catch (err) {
    return failureOrThrow(err);
  }
}

export async function deleteChannel(
  ctx: ActionCtx,
  input: { channelId: string },
): Promise<ActionOutcome<AlertWriteValue>> {
  if (!input.channelId) {
    return actionFail('invalid_input', MISSING_CHANNEL);
  }
  return adminWrite(ctx, async (tx) => {
    const current = await tx.alertChannelConfig.findUnique({ where: { id: input.channelId } });
    if (!current) {
      return fail('not_found', CHANNEL_NOT_FOUND);
    }
    await tx.alertChannelConfig.delete({ where: { id: current.id } });
    await auditAdmin(
      tx,
      ctx,
      'ALERT_CHANNEL_CHANGED',
      `deleted ${describeChannel(current.id, current.channelType, current.config)}`,
    );
    return { message: 'Channel removed.', tier: classifyAlertMutation({ kind: 'channel_delete' }) };
  });
}
