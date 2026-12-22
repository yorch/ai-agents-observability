'use server';

import {
  type RetentionConfirmation,
  setTeamRetention as setTeamRetentionDomain,
} from '@ai-agents-observability/actions';
import { revalidatePath } from 'next/cache';
import { type ActionResult, withActionResult } from '@/lib/action-result';
import { getConfig } from '@/lib/config';
import { fmtDateTime } from '@/lib/fmt';
import { requireOrgAdmin } from '@/lib/roles';
import { toActionResult, webActionCtx } from '@/lib/web-action-ctx';

/**
 * Org-admin action: set or clear a team's transcript-retention override (P9-004).
 * Empty input clears the override. Thin adapter over the domain function.
 */
export const setTeamRetention = withActionResult(async (formData) => {
  const { user } = await requireOrgAdmin();
  const raw = String(formData.get('retentionDays') ?? '').trim();
  const confirm = formData.get('confirm');
  const config = getConfig();
  const outcome = await setTeamRetentionDomain(await webActionCtx(user.id), {
    guard: {
      confirm: typeof confirm === 'string' ? confirm : undefined,
      defaultDays: config.transcriptRetentionDays,
      maxDays: config.orgMaxRetentionDays,
    },
    retentionDays: raw === '' ? null : Number(raw),
    teamId: String(formData.get('teamId') ?? ''),
  });
  if (outcome.ok && outcome.value.confirmation) {
    return askToConfirm(outcome.value.confirmation);
  }
  const result = toActionResult(outcome, ({ retentionDays }) =>
    retentionDays === null
      ? 'Override cleared.'
      : `Retention set to ${plural(retentionDays, 'day')}.`,
  );
  if (result.ok) {
    revalidatePath('/admin/retention');
  }
  return result;
});

const plural = (n: number, word: string) => `${n.toLocaleString()} ${word}${n === 1 ? '' : 's'}`;

function askToConfirm({
  cleanupAt,
  count,
  stale,
  teamName,
  token,
}: RetentionConfirmation): ActionResult {
  const transcripts = plural(count, 'stored transcript');
  const when = cleanupAt
    ? `at the next cleanup (${fmtDateTime(cleanupAt)} UTC)`
    : 'when the sweep-retention job is enabled again';
  return {
    confirm: { label: `Save and delete ${transcripts}`, value: token },
    error: `${stale ? 'The number changed since you were asked. ' : ''}Not saved yet. This permanently deletes ${transcripts} of ${teamName} ${when}. It cannot be undone.`,
    ok: false,
  };
}
