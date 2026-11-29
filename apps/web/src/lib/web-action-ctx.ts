import { WEB_CHANNEL } from '@ai-agents-observability/access';
import {
  ACTION_ERROR_DISPOSITION,
  type ActionCtx,
  type ActionOutcome,
  webActionPolicy,
} from '@ai-agents-observability/actions';
import { headers } from 'next/headers';
import { notFound, redirect } from 'next/navigation';

import type { ActionResult } from './action-result';
import { getAllRunsPrisma, getPrisma } from './prisma';
import { getRequestId } from './request-context';
import { clientIp } from './request-meta';

async function requestMeta(): Promise<{ ip: string | null; userAgent: string | null }> {
  try {
    const h = await headers();
    return { ip: clientIp(h), userAgent: h.get('user-agent') };
  } catch {
    return { ip: null, userAgent: null };
  }
}

/** The `ActionCtx` for a web request by `userId` (role is NOT carried; it is re-read in the write tx). */
export async function webActionCtx(userId: string): Promise<ActionCtx> {
  return {
    actor: { channel: WEB_CHANNEL, userId },
    // run-kind-exempt: forwards the caller's mandatory reason; each domain function argues its own.
    allRunsDb: (reason) => getAllRunsPrisma(reason),
    db: getPrisma(),
    meta: { ...(await requestMeta()), requestId: getRequestId() },
    now: () => new Date(),
    policy: webActionPolicy(),
  };
}

/**
 * Maps a domain outcome to the web `ActionResult` per `ACTION_ERROR_DISPOSITION`:
 * `not_found` becomes a 404, `redirect_login` a redirect, the rest an inline error.
 * `onOk` builds the success message from the value.
 */
export function toActionResult<T>(
  outcome: ActionOutcome<T>,
  onOk: (value: T) => string,
  options: {
    /**
     * Show a domain `not_found` ("Rule not found, refresh") inline instead of as
     * a 404 page. `forbidden` / `insufficient_scope` still 404 (they are the
     * hidden-admin-surface refusal, not a stale row).
     */
    inlineNotFound?: boolean;
  } = {},
): ActionResult {
  if (outcome.ok) {
    return { message: onOk(outcome.value), ok: true };
  }
  const disposition = ACTION_ERROR_DISPOSITION[outcome.code];
  if (disposition === 'not_found' && !(options.inlineNotFound && outcome.code === 'not_found')) {
    notFound();
  }
  if (disposition === 'redirect_login') {
    redirect('/login');
  }
  return { error: outcome.message, ok: false };
}
