'use server';

import { WEB_CHANNEL } from '@ai-agents-observability/access';
import {
  type ActionCtx,
  type ActionOutcome,
  acknowledgeAlert as acknowledgeAlertDomain,
  addChannel as addChannelDomain,
  deleteChannel as deleteChannelDomain,
  setChannelEnabled,
  setRuleEnabled,
  silenceRule as silenceRuleDomain,
  unsilenceRule as unsilenceRuleDomain,
  updateBudgetThreshold as updateBudgetThresholdDomain,
  webActionPolicy,
} from '@ai-agents-observability/actions';
import { revalidatePath } from 'next/cache';
import { headers } from 'next/headers';
import { notFound } from 'next/navigation';

import { type ActionResult, withActionResult } from '@/lib/action-result';
import { redirectToLogin } from '@/lib/auth';
import { getAllRunsPrisma, getPrisma } from '@/lib/prisma';
import { getRequestId } from '@/lib/request-context';
import { clientIp } from '@/lib/request-meta';
import { requireOrgAdmin } from '@/lib/roles';

// Thin web adapter over the domain functions in `packages/actions/src/alerts.ts`.
// This file owns the framework edges only: the cookie session, the 404/login
// mapping, request metadata and `revalidatePath`. Validation, the live role
// re-check, the write and its audit row all live in the domain function.

const PATH = '/admin/alerts';

async function webCtx(userId: string): Promise<ActionCtx> {
  let ip: string | null = null;
  let userAgent: string | null = null;
  try {
    const h = await headers();
    ip = clientIp(h);
    userAgent = h.get('user-agent');
  } catch {
    // outside a request (tests): audit rows just carry no ip/user agent
  }
  return {
    actor: { channel: WEB_CHANNEL, userId },
    // run-kind-exempt: forwards the caller's mandatory reason; each domain function argues its own.
    allRunsDb: (reason) => getAllRunsPrisma(reason),
    db: getPrisma(),
    meta: { ip, requestId: getRequestId(), userAgent },
    now: () => new Date(),
    policy: webActionPolicy(),
  };
}

async function toResult(outcome: ActionOutcome<{ message: string }>): Promise<ActionResult> {
  if (outcome.ok) {
    revalidatePath(PATH);
    return { message: outcome.value.message, ok: true };
  }
  if (outcome.code === 'unauthenticated') {
    return redirectToLogin();
  }
  if (outcome.code === 'forbidden' || outcome.code === 'insufficient_scope') {
    return notFound();
  }
  return { error: outcome.message, ok: false };
}

export const toggleRule = withActionResult(async (formData) => {
  const { user } = await requireOrgAdmin();
  return toResult(
    await setRuleEnabled(await webCtx(user.id), {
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
    await updateBudgetThresholdDomain(await webCtx(user.id), {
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
    await addChannelDomain(await webCtx(user.id), {
      channelType: String(formData.get('channelType') ?? ''),
      target: String(formData.get('target') ?? ''),
    }),
  );
});

export const toggleChannel = withActionResult(async (formData) => {
  const { user } = await requireOrgAdmin();
  return toResult(
    await setChannelEnabled(await webCtx(user.id), {
      channelId: String(formData.get('id') ?? ''),
      enabled: String(formData.get('enabled') ?? '') === 'true',
    }),
  );
});

export const deleteChannel = withActionResult(async (formData) => {
  const { user } = await requireOrgAdmin();
  return toResult(
    await deleteChannelDomain(await webCtx(user.id), {
      channelId: String(formData.get('id') ?? ''),
    }),
  );
});

/** R7: acknowledge an open alert firing ("seen it"). Audited; not the same as resolve. */
export const acknowledgeAlert = withActionResult(async (formData) => {
  const { user } = await requireOrgAdmin();
  return toResult(
    await acknowledgeAlertDomain(await webCtx(user.id), {
      alertId: String(formData.get('id') ?? ''),
    }),
  );
});

/** R7: silence a rule for a bounded window — evaluated but neither fires nor notifies. */
export const silenceRule = withActionResult(async (formData) => {
  const { user } = await requireOrgAdmin();
  return toResult(
    await silenceRuleDomain(await webCtx(user.id), {
      hours: Number(formData.get('hours') ?? 0),
      ruleId: String(formData.get('id') ?? ''),
    }),
  );
});

/** R7: lift a silence early. */
export const unsilenceRule = withActionResult(async (formData) => {
  const { user } = await requireOrgAdmin();
  return toResult(
    await unsilenceRuleDomain(await webCtx(user.id), { ruleId: String(formData.get('id') ?? '') }),
  );
});
