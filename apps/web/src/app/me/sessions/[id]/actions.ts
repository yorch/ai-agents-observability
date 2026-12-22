'use server';

import {
  linkSessionPR as linkSessionPRAction,
  revokeShare as revokeShareAction,
  shareSession as shareSessionAction,
  submitSessionFeedback as submitSessionFeedbackAction,
  unlinkSessionPR as unlinkSessionPRAction,
} from '@ai-agents-observability/actions';
import { revalidatePath } from 'next/cache';

import { withActionResult } from '@/lib/action-result';
import { currentUser, redirectToLogin } from '@/lib/auth';
import { webActionCtx } from '@/lib/web-action-ctx';

const ALLOWED_DAYS = [1, 7, 30];
const DEFAULT_DAYS = 7;

export type ShareResult =
  | { error: string }
  | { email: string; ok: true; recipientLogin: string | null; sessionId: string };

export async function shareSession(formData: FormData): Promise<ShareResult> {
  const user = await currentUser();
  if (!user) {
    return redirectToLogin();
  }

  const sessionId = String(formData.get('sessionId') ?? '').trim();
  const targetEmail = String(formData.get('email') ?? '')
    .trim()
    .toLowerCase();
  const daysRaw = Number(formData.get('days') ?? DEFAULT_DAYS);
  const days = ALLOWED_DAYS.includes(daysRaw) ? daysRaw : DEFAULT_DAYS;

  const out = await shareSessionAction(await webActionCtx(user.id), {
    days,
    email: targetEmail,
    sessionId,
  });
  if (!out.ok) {
    return { error: out.message };
  }
  revalidatePath(`/me/sessions/${sessionId}`);
  return {
    email: out.value.email,
    ok: true,
    recipientLogin: out.value.recipientLogin,
    sessionId,
  };
}

/**
 * R11 + P13-005: the session owner records their own judgement of their own
 * session — a thumbs, an optional note, and the two versioned rubric answers.
 * Own-session only; the domain function (`submitSessionFeedback` in
 * `@ai-agents-observability/actions`) checks ownership and writes the feedback
 * row and the `scores` rows in one transaction.
 */
export const submitSessionFeedback = withActionResult(async (formData) => {
  const user = await currentUser();
  if (!user) {
    return redirectToLogin();
  }

  const sessionId = String(formData.get('sessionId') ?? '').trim();
  const out = await submitSessionFeedbackAction(await webActionCtx(user.id), {
    note: String(formData.get('note') ?? ''),
    rubricOutcome: String(formData.get('rubricOutcome') ?? ''),
    rubricShape: String(formData.get('rubricShape') ?? ''),
    sentiment: String(formData.get('sentiment') ?? ''),
    sessionId,
  });
  if (!out.ok) {
    return { error: out.message, ok: false };
  }
  revalidatePath(`/me/sessions/${sessionId}`);
  return { ok: true };
});

export type PRLinkResult = { error: string } | { ok: true };

/**
 * Manually link this session to a PR in the session's repository — the escape
 * hatch for every case the automatic heuristics miss. Own-session only; the PR
 * must already be tracked.
 */
export async function linkSessionPR(formData: FormData): Promise<PRLinkResult> {
  const user = await currentUser();
  if (!user) {
    return redirectToLogin();
  }

  const sessionId = String(formData.get('sessionId') ?? '').trim();
  const prNumber = Number.parseInt(String(formData.get('prNumber') ?? ''), 10);

  const out = await linkSessionPRAction(await webActionCtx(user.id), { prNumber, sessionId });
  if (!out.ok) {
    return { error: out.message };
  }
  revalidatePath(`/me/sessions/${sessionId}`);
  return { ok: true };
}

/** Removes a MANUAL link (automatic links are owned by the pipeline). */
export async function unlinkSessionPR(formData: FormData): Promise<PRLinkResult> {
  const user = await currentUser();
  if (!user) {
    return redirectToLogin();
  }

  const sessionId = String(formData.get('sessionId') ?? '').trim();
  const prNumber = Number.parseInt(String(formData.get('prNumber') ?? ''), 10);

  const out = await unlinkSessionPRAction(await webActionCtx(user.id), { prNumber, sessionId });
  if (!out.ok) {
    return { error: out.message };
  }
  revalidatePath(`/me/sessions/${sessionId}`);
  return { ok: true };
}

/**
 * Lets the session owner revoke a share they made on their own session. Every
 * rejection names what went wrong; the stale-share rejections also revalidate
 * because the row the owner just clicked is stale either way.
 */
export const revokeShare = withActionResult(async (formData) => {
  const user = await currentUser();
  if (!user) {
    return redirectToLogin();
  }

  const grantId = String(formData.get('grantId') ?? '').trim();
  const sessionId = String(formData.get('sessionId') ?? '').trim();

  const out = await revokeShareAction(await webActionCtx(user.id), { grantId, sessionId });
  if (!out.ok) {
    if (sessionId && (out.code === 'conflict' || out.message.startsWith('That share'))) {
      revalidatePath(`/me/sessions/${sessionId}`);
    }
    return { error: out.message, ok: false };
  }
  revalidatePath(`/me/sessions/${sessionId}`);
  return { message: 'Access revoked.', ok: true };
});
