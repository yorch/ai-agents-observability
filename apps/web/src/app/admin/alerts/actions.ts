'use server';

import {
  type ActionOutcome,
  acknowledgeAlert as acknowledgeAlertDomain,
  addChannel as addChannelDomain,
  deleteChannel as deleteChannelDomain,
  setChannelEnabled,
  setRuleEnabled,
  silenceRule as silenceRuleDomain,
  unsilenceRule as unsilenceRuleDomain,
  updateBudgetThreshold as updateBudgetThresholdDomain,
} from '@ai-agents-observability/actions';
import { revalidatePath } from 'next/cache';

import { type ActionResult, withActionResult } from '@/lib/action-result';
import { requireOrgAdmin } from '@/lib/roles';
import { toActionResult, webActionCtx } from '@/lib/web-action-ctx';

// Thin web adapter over the domain functions in `packages/actions/src/alerts.ts`.
// This file owns the framework edges only: the cookie session, the 404/login
// mapping, request metadata and `revalidatePath`. Validation, the live role
// re-check, the write and its audit row all live in the domain function.

const PATH = '/admin/alerts';

function toResult(outcome: ActionOutcome<{ message: string }>): ActionResult {
  const result = toActionResult(outcome, (v) => v.message, { inlineNotFound: true });
  if (result.ok) {
    revalidatePath(PATH);
  }
  return result;
}

export const toggleRule = withActionResult(async (formData) => {
  const { user } = await requireOrgAdmin();
  return toResult(
    await setRuleEnabled(await webActionCtx(user.id), {
      enabled: String(formData.get('enabled') ?? '') === 'true',
      ruleId: String(formData.get('id') ?? ''),
    }),
  );
});

/**
 * Set the spend budget (params.budgetUsd, optional params.windowDays) for a
 * budget_threshold rule. The evaluator is inert until a positive budget is set.
 */
export const updateBudgetThreshold = withActionResult(async (formData) => {
  const { user } = await requireOrgAdmin();
  return toResult(
    await updateBudgetThresholdDomain(await webActionCtx(user.id), {
      budgetUsd: formData.get('budgetUsd'),
      ruleId: String(formData.get('id') ?? ''),
      windowDays: formData.get('windowDays'),
    }),
  );
});

/** Add a notification channel. The target is validated (SSRF) in the domain function. */
export const addChannel = withActionResult(async (formData) => {
  const { user } = await requireOrgAdmin();
  return toResult(
    await addChannelDomain(await webActionCtx(user.id), {
      channelType: String(formData.get('channelType') ?? ''),
      target: String(formData.get('target') ?? ''),
    }),
  );
});

export const toggleChannel = withActionResult(async (formData) => {
  const { user } = await requireOrgAdmin();
  return toResult(
    await setChannelEnabled(await webActionCtx(user.id), {
      channelId: String(formData.get('id') ?? ''),
      enabled: String(formData.get('enabled') ?? '') === 'true',
    }),
  );
});

export const deleteChannel = withActionResult(async (formData) => {
  const { user } = await requireOrgAdmin();
  return toResult(
    await deleteChannelDomain(await webActionCtx(user.id), {
      channelId: String(formData.get('id') ?? ''),
    }),
  );
});

/** R7: acknowledge an open alert firing ("seen it"). Audited; not the same as resolve. */
export const acknowledgeAlert = withActionResult(async (formData) => {
  const { user } = await requireOrgAdmin();
  return toResult(
    await acknowledgeAlertDomain(await webActionCtx(user.id), {
      alertId: String(formData.get('id') ?? ''),
    }),
  );
});

/** R7: silence a rule for a bounded window — evaluated but neither fires nor notifies. */
export const silenceRule = withActionResult(async (formData) => {
  const { user } = await requireOrgAdmin();
  return toResult(
    await silenceRuleDomain(await webActionCtx(user.id), {
      hours: Number(formData.get('hours') ?? 0),
      ruleId: String(formData.get('id') ?? ''),
    }),
  );
});

/** R7: lift a silence early. */
export const unsilenceRule = withActionResult(async (formData) => {
  const { user } = await requireOrgAdmin();
  return toResult(
    await unsilenceRuleDomain(await webActionCtx(user.id), {
      ruleId: String(formData.get('id') ?? ''),
    }),
  );
});
