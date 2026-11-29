'use server';

import { setTeamRetention as setTeamRetentionDomain } from '@ai-agents-observability/actions';
import { revalidatePath } from 'next/cache';
import { withActionResult } from '@/lib/action-result';
import { requireOrgAdmin } from '@/lib/roles';
import { toActionResult, webActionCtx } from '@/lib/web-action-ctx';

/**
 * Org-admin action: set or clear a team's transcript-retention override (P9-004).
 * Empty input clears the override. Thin adapter over the domain function.
 */
export const setTeamRetention = withActionResult(async (formData) => {
  const { user } = await requireOrgAdmin();
  const raw = String(formData.get('retentionDays') ?? '').trim();
  const outcome = await setTeamRetentionDomain(await webActionCtx(user.id), {
    retentionDays: raw === '' ? null : Number(raw),
    teamId: String(formData.get('teamId') ?? ''),
  });
  const result = toActionResult(outcome, (v) =>
    v.retentionDays === null ? 'Override cleared.' : `Retention set to ${v.retentionDays} days.`,
  );
  if (result.ok) {
    revalidatePath('/admin/retention');
  }
  return result;
});
