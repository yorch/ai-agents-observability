'use server';

import { personLabel } from '@ai-agents-observability/access';
import {
  approveAllPending as approveAllPendingDomain,
  approveGrant as approveGrantDomain,
  requestGrant as requestGrantDomain,
  revokeGrant as revokeGrantDomain,
} from '@ai-agents-observability/actions';
import type { GrantScope } from '@ai-agents-observability/db';
import {
  describeAccessGrants,
  getAccessGrant,
} from '@ai-agents-observability/queries/page-queries/admin';
import { isUuid } from '@ai-agents-observability/schemas';
import { revalidatePath } from 'next/cache';
import { withActionResult } from '@/lib/action-result';
import { fmtDateTime } from '@/lib/fmt';
import { resolveGrantTarget } from '@/lib/grant-target';
import { getPrisma } from '@/lib/prisma';
import '@/lib/queries-config';
import { requireGrantRequester, requireOrgAdmin } from '@/lib/roles';
import { toActionResult, webActionCtx } from '@/lib/web-action-ctx';

function parseHours(formData: FormData): number | null {
  const raw = String(formData.get('hours') ?? '').trim();
  return Number(raw) > 0 ? Number(raw) : null;
}

/** Who a grant is for and what it opens, for the message after deciding it. */
async function grantInWords(id: string): Promise<{ what: string; who: string }> {
  const grant = isUuid(id) ? await getAccessGrant(id) : null;
  const parties = grant ? (await describeAccessGrants([grant])).get(id) : undefined;
  const owner = parties?.owner ? personLabel(parties.owner) : 'a deleted account';
  return {
    what:
      grant?.scope === 'SINGLE_SESSION' ? `one session of ${owner}` : `all sessions of ${owner}`,
    who: personLabel(parties?.requester ?? {}),
  };
}

/**
 * Request a time-boxed transcript-access grant (DESIGN_DOC §8.4). org_admin or
 * investigator; the grant starts UNAPPROVED and grants nothing until a (different)
 * org_admin approves. Thin adapter over the domain function.
 */
export const requestGrant = withActionResult(async (formData) => {
  const { user } = await requireGrantRequester();
  const scope = String(formData.get('scope') ?? '');
  const target = await resolveGrantTarget(getPrisma(), {
    scope,
    session: String(formData.get('targetSession') ?? ''),
    user: String(formData.get('targetUser') ?? ''),
  });
  if (!target.ok) {
    return target;
  }
  const reason = String(formData.get('justification') ?? '').trim();
  const outcome = await requestGrantDomain(await webActionCtx(user.id), {
    // The login or email goes on the record as typed: the requester, whose own list
    // names nobody before the approval, and the approving admin can both tell who was meant.
    justification:
      target.login && reason
        ? `[${target.login.includes('@') ? '' : '@'}${target.login}] ${reason}`
        : reason,
    scope: scope as GrantScope,
    targetSessionId: target.targetSessionId,
    targetUserId: target.targetUserId,
  });
  const result = toActionResult(
    outcome,
    () => 'Request submitted. An org admin has to approve it.',
  );
  if (result.ok) {
    revalidatePath('/admin/access-grants');
    revalidatePath('/me/grants');
  }
  return result;
});

/** Approve one pending grant (default 48h; more than 720h is rejected). Refuses self-approval. */
export const approveGrant = withActionResult(async (formData) => {
  const { user } = await requireOrgAdmin();
  const id = String(formData.get('id') ?? '');
  const outcome = await approveGrantDomain(await webActionCtx(user.id), {
    hours: parseHours(formData),
    id,
  });
  const { what, who } = await grantInWords(id);
  const result = toActionResult(
    outcome,
    (v) => `${who} can open ${what} until ${fmtDateTime(v.expiresAt)} UTC.`,
  );
  revalidatePath('/admin/access-grants');
  return result;
});

/** R8: approve every listed pending grant except the actor's own, with one bounded window. */
export const approveAllPending = withActionResult(async (formData) => {
  const { user } = await requireOrgAdmin();
  const outcome = await approveAllPendingDomain(await webActionCtx(user.id), {
    hours: parseHours(formData),
    // Only what the admin was shown: a request filed after the page rendered
    // waits for the next look.
    ids: formData.getAll('id').map(String),
  });
  const result = toActionResult(outcome, (v) => {
    const approved = `Approved ${v.approved} ${v.approved === 1 ? 'request' : 'requests'}.`;
    return v.skippedOwn > 0
      ? `${approved} Skipped ${v.skippedOwn} of your own: another admin must approve them.`
      : approved;
  });
  revalidatePath('/admin/access-grants');
  return result;
});

/** Revoke an active grant immediately (sets revoked_at). Audited. */
export const revokeGrant = withActionResult(async (formData) => {
  const { user } = await requireOrgAdmin();
  const id = String(formData.get('id') ?? '');
  const outcome = await revokeGrantDomain(await webActionCtx(user.id), { id });
  const { what, who } = await grantInWords(id);
  const result = toActionResult(outcome, (v) =>
    v.wasPending
      ? `Closed the request of ${who}. It gave no access.`
      : `${who} can no longer open ${what} with this grant.`,
  );
  revalidatePath('/admin/access-grants');
  return result;
});
