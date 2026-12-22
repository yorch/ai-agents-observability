'use server';

import {
  type ActionOutcome,
  classifyJobMutation,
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
  // A conflict refreshes too, so the page shows what the other admin saved.
  if (result.ok || (!outcome.ok && outcome.code === 'conflict')) {
    revalidatePath('/admin/jobs');
  }
  return result;
}

type Schedule = { enabled: boolean; runHourUtc: number; runMinuteUtc: number };

/** The `expected` field: what the form was rendered from, as `enabled:hour:minute`. */
function parseSchedule(raw: string): Schedule | null {
  const match = /^(true|false):(\d{1,2}):(\d{1,2})$/.exec(raw);
  return match
    ? {
        enabled: match[1] === 'true',
        runHourUtc: Number(match[2]),
        runMinuteUtc: Number(match[3]),
      }
    : null;
}

export const updateJobConfig = withActionResult(async (formData) => {
  const { user } = await requireOrgAdmin();
  // String(...) rather than `as string`: FormData.get returns
  // FormDataEntryValue | null, so a File or null must not be interpolated into
  // an error message as "[object File]".
  const jobName = String(formData.get('jobName') ?? '');
  const next: Schedule = {
    enabled: formData.get('enabled') === 'on',
    // NaN fails the domain's integer-range check, as before.
    runHourUtc: Number(formData.get('runHourUtc')),
    runMinuteUtc: Number(formData.get('runMinuteUtc')),
  };
  const expected = parseSchedule(String(formData.get('expected') ?? ''));
  if (!expected) {
    return { error: 'This page is out of date. Refresh it and try again.', ok: false };
  }
  const token = `${next.enabled}:${next.runHourUtc}:${next.runMinuteUtc}`;
  const changed = token !== `${expected.enabled}:${expected.runHourUtc}:${expected.runMinuteUtc}`;
  // The same tiers mcp asks an extra approval for. `expected.enabled` can be trusted: the
  // domain refuses the write when it is not what is stored.
  const tier = classifyJobMutation({
    enabled: next.enabled,
    jobName,
    kind: 'config',
    wasEnabled: expected.enabled,
  });
  if (tier === 2 && changed && formData.get('confirm') !== token) {
    return {
      confirm: { label: 'Yes, save this change', value: token },
      error: `Not saved yet. ${consequence(jobName, next.enabled)}`,
      ok: false,
    };
  }
  return toResult(
    await updateJobConfigDomain(await webActionCtx(user.id), { ...next, expected, jobName }),
  );
});

function consequence(jobName: string, enabled: boolean): string {
  if (jobName === 'judge-sessions') {
    return 'Enabling judge-sessions sends developer transcripts to a paid model.';
  }
  if (jobName === 'sweep-retention') {
    return 'Disabling sweep-retention keeps transcripts past their retention period.';
  }
  if (jobName === 'evaluate-alerts') {
    return enabled
      ? 'This changes when alerts, including security alerts, are checked and sent.'
      : 'Disabling evaluate-alerts stops every alert, including security alerts.';
  }
  return 'This change has security or cost consequences.';
}

/** Jobs whose manual run cannot be taken back, and what it does. */
const RUN_WARNING: Record<string, string> = {
  'evaluate-alerts': 'This checks the alert rules and sends new alerts to every enabled channel.',
  'repair-claude-usage-apply':
    'This deletes the surplus usage rows and lowers past cost. It cannot be undone. Run repair-claude-usage first to see what changes, and back up the database.',
  'reprice-events-apply':
    'This overwrites past cost with the current prices. It cannot be undone. Run reprice-events first to see what changes, and back up the database.',
  'send-report-digest': 'This sends the report digest to every enabled alert channel.',
  'sweep-retention':
    'This permanently deletes the transcripts that are past their retention period.',
};

export const triggerJob = withActionResult(async (formData) => {
  const { user } = await requireOrgAdmin();
  const jobName = String(formData.get('jobName') ?? '');
  const warning = RUN_WARNING[jobName];
  if (warning && formData.get('confirm') !== `run:${jobName}`) {
    return {
      confirm: { label: 'Yes, run it now', value: `run:${jobName}` },
      error: `Not started yet. ${warning}`,
      ok: false,
    };
  }
  return toResult(await triggerJobDomain(await webActionCtx(user.id), { jobName }));
});
