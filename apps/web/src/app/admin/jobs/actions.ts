'use server';

import { WEB_CHANNEL } from '@ai-agents-observability/access';
import {
  type ActionCtx,
  type ActionOutcome,
  triggerJob as triggerJobDomain,
  updateJobConfig as updateJobConfigDomain,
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

// Thin web adapter over `packages/actions/src/jobs.ts` (validation, live admin
// re-check, write and audit row are in the domain function).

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
    revalidatePath('/admin/jobs');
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

export const updateJobConfig = withActionResult(async (formData) => {
  const { user } = await requireOrgAdmin();
  // String(...) rather than `as string`: FormData.get returns
  // FormDataEntryValue | null, so a File or null must not be interpolated into
  // an error message as "[object File]".
  return toResult(
    await updateJobConfigDomain(await webCtx(user.id), {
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
    await triggerJobDomain(await webCtx(user.id), {
      jobName: String(formData.get('jobName') ?? ''),
    }),
  );
});
