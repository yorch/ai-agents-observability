'use server';

import {
  type ActionOutcome,
  parseModelList,
  setAllowedModels as setAllowedModelsDomain,
  setCheapCategories as setCheapCategoriesDomain,
  setModelTierOverride as setModelTierOverrideDomain,
} from '@ai-agents-observability/actions';
import { revalidatePath } from 'next/cache';

import { type ActionResult, withActionResult } from '@/lib/action-result';
import { getModelPrices } from '@/lib/price-client';
import { requireOrgAdmin } from '@/lib/roles';
import { toActionResult, webActionCtx } from '@/lib/web-action-ctx';

// Thin web adapter over `packages/actions/src/model-policy.ts`. Parsing,
// validation, the live admin re-check, the upsert and the MODEL_POLICY_CHANGED
// audit row (with before/after) are in the domain functions.

const PATH = '/admin/model-policy';

function toResult(outcome: ActionOutcome<{ message: string }>): ActionResult {
  const result = toActionResult(outcome, (v) => v.message, { inlineNotFound: true });
  if (result.ok) {
    revalidatePath(PATH);
  }
  return result;
}

/**
 * Set or clear one model's tier override. An empty `tier` clears it, dropping
 * that model back to the price-derived tier. The stored JSON is merged, never
 * replaced.
 */
export const setModelTierOverride = withActionResult(async (formData) => {
  const { user } = await requireOrgAdmin();
  return toResult(
    await setModelTierOverrideDomain(await webActionCtx(user.id), {
      agentType: String(formData.get('agentType') ?? ''),
      model: String(formData.get('model') ?? ''),
      tier: String(formData.get('tier') ?? ''),
    }),
  );
});

/** Replace one agent's allow-list. Empty means no allow-list (every model allowed). */
export const setAllowedModels = withActionResult(async (formData) => {
  const { user } = await requireOrgAdmin();
  const agentType = String(formData.get('agentType') ?? '');
  const models = String(formData.get('models') ?? '');
  const result = toResult(
    await setAllowedModelsDomain(await webActionCtx(user.id), { agentType, models }),
  );
  // A model may be allowed before it is priced, so an unknown id is saved but pointed out.
  const prices = result.ok ? await getModelPrices(agentType.toLowerCase()) : null;
  if (result.ok && prices && Object.keys(prices).length > 0) {
    const unknown = parseModelList(models).filter((m) => !Object.hasOwn(prices, m));
    if (unknown.length > 0) {
      return {
        message: `${result.message} Not in the price table, check the spelling: ${unknown.join(', ')}`,
        ok: true,
      };
    }
  }
  return result;
});

/** Replace one agent's cheap-work tool categories. Empty falls back to the defaults. */
export const setCheapCategories = withActionResult(async (formData) => {
  const { user } = await requireOrgAdmin();
  return toResult(
    await setCheapCategoriesDomain(await webActionCtx(user.id), {
      agentType: String(formData.get('agentType') ?? ''),
      categories: String(formData.get('categories') ?? ''),
    }),
  );
});
