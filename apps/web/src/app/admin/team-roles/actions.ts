'use server';

import { setTeamRole as setTeamRoleDomain } from '@ai-agents-observability/actions';
import type { TeamRole } from '@ai-agents-observability/db';
import { revalidatePath } from 'next/cache';

import { withActionResult } from '@/lib/action-result';
import { requireOrgAdmin } from '@/lib/roles';
import { toActionResult, webActionCtx } from '@/lib/web-action-ctx';

/**
 * Org-admin action: explicitly set a team member's role (member / lead). Dashboard
 * team-lead visibility is granted, never inferred. Thin adapter over the domain
 * function (self changes refused, audited in-transaction).
 */
export const setTeamRole = withActionResult(async (formData) => {
  const { user } = await requireOrgAdmin();
  const outcome = await setTeamRoleDomain(await webActionCtx(user.id), {
    role: String(formData.get('role') ?? '') as TeamRole,
    teamId: String(formData.get('teamId') ?? ''),
    userId: String(formData.get('userId') ?? ''),
  });
  const result = toActionResult(outcome, () => 'Role updated.');
  if (result.ok) {
    revalidatePath('/admin/team-roles');
  }
  return result;
});
