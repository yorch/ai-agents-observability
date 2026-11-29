'use server';

import { setOrgRole as setOrgRoleDomain } from '@ai-agents-observability/actions';
import type { OrgRole } from '@ai-agents-observability/db';
import { revalidatePath } from 'next/cache';

import { withActionResult } from '@/lib/action-result';
import { requireOrgAdmin } from '@/lib/roles';
import { toActionResult, webActionCtx } from '@/lib/web-action-ctx';

/**
 * Org-admin action: set a user's org role (P9-005). Thin adapter: validation, the
 * self-change refusal, the locked last-admin guard and the audit row all live in
 * the domain function.
 */
export const setOrgRole = withActionResult(async (formData) => {
  const { user } = await requireOrgAdmin();
  const outcome = await setOrgRoleDomain(await webActionCtx(user.id), {
    role: String(formData.get('role') ?? '') as OrgRole,
    userId: String(formData.get('userId') ?? ''),
  });
  const result = toActionResult(outcome, () => 'Role updated.');
  if (result.ok) {
    revalidatePath('/admin/org-roles');
  }
  return result;
});
