'use server';

import {
  type ActionOutcome,
  triggerJob as triggerJobDomain,
  updateJobConfig as updateJobConfigDomain,
} from '@ai-agents-observability/actions';
import { revalidatePath } from 'next/cache';

import { type ActionResult, withActionResult } from '@/lib/action-result';
import { requireOrgAdmin } from '@/lib/roles';
import { toActionResult, webActionCtx } from '@/lib/web-action-ctx';

// Thin web adapter over `packages/actions/src/jobs.ts` (validation, live admin
// re-check, write and audit row are in the domain function).

function toResult(outcome: ActionOutcome<{ message: string }>): ActionResult {
  const result = toActionResult(outcome, (v) => v.message, { inlineNotFound: true });
  if (result.ok) {
    revalidatePath('/admin/jobs');
  }
  return result;
}

export const updateJobConfig = withActionResult(async (formData) => {
  const { user } = await requireOrgAdmin();
  // String(...) rather than `as string`: FormData.get returns
  // FormDataEntryValue | null, so a File or null must not be interpolated into
  // an error message as "[object File]".
  return toResult(
    await updateJobConfigDomain(await webActionCtx(user.id), {
      enabled: formData.get('enabled') === 'on',
      jobName: String(formData.get('jobName') ?? ''),
      // NaN fails the domain's integer-range check, as before.
      runHourUtc: Number(formData.get('runHourUtc')),
      runMinuteUtc: Number(formData.get('runMinuteUtc')),
    }),
  );
});

export const triggerJob = withActionResult(async (formData) => {
  const { user } = await requireOrgAdmin();
  return toResult(
    await triggerJobDomain(await webActionCtx(user.id), {
      jobName: String(formData.get('jobName') ?? ''),
    }),
  );
});
