import {
  acknowledgeAlert,
  isSecurityRuleType,
  isThresholdRaise,
  setRuleEnabled,
  silenceRule,
  unsilenceRule,
  updateBudgetThreshold,
} from '@ai-agents-observability/actions';
import {
  adminAcknowledgeAlert,
  adminSetAlertRuleEnabled,
  adminSilenceAlertRule,
  adminUnsilenceAlertRule,
  adminUpdateBudgetThreshold,
  BudgetThresholdParamsSchema,
  parseBudgetThresholdParams,
  type ToolFacts,
} from '@ai-agents-observability/schemas';

import {
  defineTool,
  hashBeforeImage,
  McpToolError,
  type RegisteredTool,
  type ToolCtx,
  unwrapAction,
} from '../registry';
import {
  applied,
  assertTierHeld,
  entry,
  isOrgAdminPrincipal,
  iso,
  isUuid,
  lockRows,
  NON_ADMIN_FACTS,
  notFound,
  text,
  uuidOrNotFound,
} from './shared';

/** One rule, or `not_found`. A malformed id is `not_found`, never a Prisma error. */
async function loadRule(ctx: ToolCtx, ruleId: string) {
  await lockRows(ctx, 'alert_rules', [uuidOrNotFound(ruleId)]);
  const rule = await ctx.db.alertRule.findUnique({ where: { id: uuidOrNotFound(ruleId) } });
  if (!rule) {
    throw notFound();
  }
  return rule;
}

/** The part of a rule a before-image covers: what these tools change. */
function ruleState(rule: {
  id: string;
  enabled: boolean;
  params: unknown;
  ruleType: string;
  silencedUntil: Date | null;
}) {
  return {
    enabled: rule.enabled,
    id: rule.id,
    params: rule.params,
    ruleType: rule.ruleType,
    silencedUntil: iso(rule.silencedUntil),
  };
}

/**
 * Is the target a security control? Resolved before the scope check (design F18). A rule
 * that does not exist, or a caller who is not an admin, is reported as non-security: the
 * former is `not_found` in the preview, the latter is refused by the role predicate.
 */
async function resolveSecurityFact(ctx: ToolCtx, ruleId: string): Promise<ToolFacts> {
  if (!isOrgAdminPrincipal(ctx)) {
    return NON_ADMIN_FACTS;
  }
  if (!isUuid(ruleId)) {
    return NON_ADMIN_FACTS;
  }
  const rule = await ctx.db.alertRule.findUnique({
    select: { ruleType: true },
    where: { id: ruleId },
  });
  return { securityRule: rule ? isSecurityRuleType(rule.ruleType) : false };
}

const setEnabled = defineTool(
  adminSetAlertRuleEnabled,
  async (ctx, input) => {
    const out = unwrapAction(
      await setRuleEnabled(ctx.actionCtx(), { enabled: input.enabled, ruleId: input.rule_id }),
    );
    assertTierHeld(ctx, out.tier);
    return applied(ctx, { target_id: input.rule_id });
  },
  {
    async beforeImage(ctx, input) {
      return hashBeforeImage(ruleState(await loadRule(ctx, input.rule_id)));
    },
    async preview(ctx, input) {
      const rule = await loadRule(ctx, input.rule_id);
      return {
        beforeHash: await hashBeforeImage(ruleState(rule)),
        diff: [
          entry('rule', text(rule.name), text(rule.name)),
          entry('enabled', rule.enabled, input.enabled),
        ],
        targets: [rule.id],
        will_change: input.enabled ? 'Enable this alert rule' : 'Disable this alert rule',
      };
    },
    resolveFacts: (ctx, input) => resolveSecurityFact(ctx, input.rule_id),
  },
);

const updateBudget = defineTool(
  adminUpdateBudgetThreshold,
  async (ctx, input) => {
    const out = unwrapAction(
      await updateBudgetThreshold(ctx.actionCtx(), {
        budgetUsd: input.params.budgetUsd,
        ruleId: input.rule_id,
        windowDays: input.params.windowDays,
      }),
    );
    assertTierHeld(ctx, out.tier);
    return applied(ctx, { target_id: input.rule_id });
  },
  {
    async beforeImage(ctx, input) {
      return hashBeforeImage(ruleState(await loadRule(ctx, input.rule_id)));
    },
    async preview(ctx, input) {
      const rule = await loadRule(ctx, input.rule_id);
      if (rule.ruleType !== 'budget_threshold') {
        throw new McpToolError(
          'invalid_input',
          'This rule has no budget. Use the id of a budget_threshold rule from admin_get_settings.',
        );
      }
      const before = parseBudgetThresholdParams(rule.params);
      const after = BudgetThresholdParamsSchema.parse(input.params);
      return {
        beforeHash: await hashBeforeImage(ruleState(rule)),
        diff: [
          entry('rule', text(rule.name), text(rule.name)),
          entry('budget_usd', before?.budgetUsd ?? null, after.budgetUsd),
          entry('window_days', before?.windowDays ?? null, after.windowDays),
        ],
        targets: [rule.id],
        will_change: 'Change the budget threshold of this alert rule',
      };
    },
    async resolveFacts(ctx, input): Promise<ToolFacts> {
      if (!isOrgAdminPrincipal(ctx) || !isUuid(input.rule_id)) {
        return NON_ADMIN_FACTS;
      }
      const rule = await ctx.db.alertRule.findUnique({
        select: { params: true, ruleType: true },
        where: { id: input.rule_id },
      });
      if (!rule) {
        return NON_ADMIN_FACTS;
      }
      // Fail toward "raised": an unparseable change is treated as loosening detection.
      const after = BudgetThresholdParamsSchema.safeParse(input.params);
      return {
        raisesThreshold: !after.success || isThresholdRaise(rule.params, after.data),
        securityRule: isSecurityRuleType(rule.ruleType),
      };
    },
  },
);

/** Is the event's rule a security control? Absent facts fail closed (tier 2). */
async function resolveEventFact(ctx: ToolCtx, eventId: string): Promise<ToolFacts> {
  if (!isOrgAdminPrincipal(ctx) || !/^\d{1,18}$/.test(eventId)) {
    return NON_ADMIN_FACTS;
  }
  const ev = await ctx.db.alertEvent.findUnique({
    select: { ruleId: true },
    where: { id: BigInt(eventId) },
  });
  if (!ev) {
    return NON_ADMIN_FACTS;
  }
  const rule = await ctx.db.alertRule.findUnique({
    select: { ruleType: true },
    where: { id: ev.ruleId },
  });
  // An event whose rule cannot be read is treated as a security one (fail closed).
  return { securityRule: rule ? isSecurityRuleType(rule.ruleType) : true };
}

const acknowledge = defineTool(
  adminAcknowledgeAlert,
  async (ctx, input) => {
    const out = unwrapAction(await acknowledgeAlert(ctx.actionCtx(), { alertId: input.event_id }));
    assertTierHeld(ctx, out.tier);
    return applied(ctx, { target_id: input.event_id });
  },
  {
    async beforeImage(ctx, input) {
      const ev = await loadEvent(ctx, input.event_id);
      return hashBeforeImage({ acknowledgedAt: iso(ev.acknowledgedAt), id: input.event_id });
    },
    async preview(ctx, input) {
      const ev = await loadEvent(ctx, input.event_id);
      return {
        beforeHash: await hashBeforeImage({
          acknowledgedAt: iso(ev.acknowledgedAt),
          id: input.event_id,
        }),
        diff: [
          entry('rule', text(ev.ruleName), text(ev.ruleName)),
          entry('fired_at', text(iso(ev.firedAt)), text(iso(ev.firedAt))),
          entry('acknowledged', ev.acknowledgedAt !== null, true),
        ],
        targets: [input.event_id],
        will_change: 'Acknowledge this alert event',
      };
    },
    resolveFacts: (ctx, input) => resolveEventFact(ctx, input.event_id),
  },
);

async function loadEvent(ctx: ToolCtx, eventId: string) {
  // Alert event ids are bigints; bound the length so BigInt() cannot overflow int64.
  if (!/^\d{1,18}$/.test(eventId)) {
    throw notFound();
  }
  const ev = await ctx.db.alertEvent.findUnique({
    select: { acknowledgedAt: true, firedAt: true, ruleId: true },
    where: { id: BigInt(eventId) },
  });
  if (!ev) {
    throw notFound();
  }
  const rule = await ctx.db.alertRule.findUnique({
    select: { name: true },
    where: { id: ev.ruleId },
  });
  return { ...ev, ruleName: rule?.name ?? null };
}

const silence = defineTool(
  adminSilenceAlertRule,
  async (ctx, input) => {
    const out = unwrapAction(
      await silenceRule(ctx.actionCtx(), { hours: input.hours, ruleId: input.rule_id }),
    );
    assertTierHeld(ctx, out.tier);
    return applied(ctx, { target_id: input.rule_id });
  },
  {
    async beforeImage(ctx, input) {
      return hashBeforeImage(ruleState(await loadRule(ctx, input.rule_id)));
    },
    async preview(ctx, input) {
      const rule = await loadRule(ctx, input.rule_id);
      const until = new Date(ctx.now().getTime() + input.hours * 3_600_000);
      return {
        beforeHash: await hashBeforeImage(ruleState(rule)),
        diff: [
          entry('rule', text(rule.name), text(rule.name)),
          entry('silenced_until', text(iso(rule.silencedUntil)), text(until.toISOString())),
        ],
        targets: [rule.id],
        will_change: 'Silence this alert rule for the chosen number of hours',
      };
    },
    resolveFacts: (ctx, input) => resolveSecurityFact(ctx, input.rule_id),
  },
);

const unsilence = defineTool(
  adminUnsilenceAlertRule,
  async (ctx, input) => {
    const out = unwrapAction(await unsilenceRule(ctx.actionCtx(), { ruleId: input.rule_id }));
    assertTierHeld(ctx, out.tier);
    return applied(ctx, { target_id: input.rule_id });
  },
  {
    async beforeImage(ctx, input) {
      return hashBeforeImage(ruleState(await loadRule(ctx, input.rule_id)));
    },
    async preview(ctx, input) {
      const rule = await loadRule(ctx, input.rule_id);
      return {
        beforeHash: await hashBeforeImage(ruleState(rule)),
        diff: [
          entry('rule', text(rule.name), text(rule.name)),
          entry('silenced_until', text(iso(rule.silencedUntil)), null),
        ],
        targets: [rule.id],
        will_change: 'Remove the silence from this alert rule',
      };
    },
  },
);

export const alertTools: readonly RegisteredTool[] = [
  setEnabled,
  updateBudget,
  acknowledge,
  silence,
  unsilence,
];
