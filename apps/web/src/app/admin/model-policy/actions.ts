'use server';

import { WEB_CHANNEL } from '@ai-agents-observability/access';
import {
  type ActionCtx,
  type ActionOutcome,
  setAllowedModels as setAllowedModelsDomain,
  setCheapCategories as setCheapCategoriesDomain,
  setModelTierOverride as setModelTierOverrideDomain,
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

// Thin web adapter over `packages/actions/src/model-policy.ts`. Parsing,
// validation, the live admin re-check, the upsert and the MODEL_POLICY_CHANGED
// audit row (with before/after) are in the domain functions.

const PATH = '/admin/model-policy';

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

/**
 * Set or clear one model's tier override. An empty `tier` clears it, dropping
 * that model back to the price-derived tier. The stored JSON is merged, never
 * replaced.
 */
export const setModelTierOverride = withActionResult(async (formData) => {
  const { user } = await requireOrgAdmin();
  return toResult(
    await setModelTierOverrideDomain(await webCtx(user.id), {
      agentType: String(formData.get('agentType') ?? ''),
      model: String(formData.get('model') ?? ''),
      tier: String(formData.get('tier') ?? ''),
    }),
  );
});

/** Replace one agent's allow-list. Empty means no allow-list (every model allowed). */
export const setAllowedModels = withActionResult(async (formData) => {
  const { user } = await requireOrgAdmin();
  return toResult(
    await setAllowedModelsDomain(await webCtx(user.id), {
      agentType: String(formData.get('agentType') ?? ''),
      models: String(formData.get('models') ?? ''),
    }),
  );
});

/** Replace one agent's cheap-work tool categories. Empty falls back to the defaults. */
export const setCheapCategories = withActionResult(async (formData) => {
  const { user } = await requireOrgAdmin();
  return toResult(
    await setCheapCategoriesDomain(await webCtx(user.id), {
      agentType: String(formData.get('agentType') ?? ''),
      categories: String(formData.get('categories') ?? ''),
    }),
  );
});
