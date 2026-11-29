import { isUniqueViolation } from '@ai-agents-observability/db';

import type { ActionCtx } from './ctx';
import { type ActionOutcome, actionFail, actionOk } from './errors';
import { liveTx } from './roles';

export const MAX_DISPLAY_NAME_LENGTH = 120;
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export type UpdateProfileInput = {
  /** Trimmed here; empty clears the display name. */
  displayName: string;
  /**
   * WEB ONLY. The email is the login identifier and the key a share resolves
   * its target by, so changing it never goes over mcp: any channel other than
   * `web` that supplies it is refused. `undefined` leaves the email untouched;
   * an empty string clears it (today's web behaviour).
   */
  email?: string | undefined;
};

/** Own-profile write: display name, and (web only) email. Unaudited by design (reversible own data). */
export async function updateProfile(
  ctx: ActionCtx,
  input: UpdateProfileInput,
): Promise<ActionOutcome<{ displayName: string | null; email?: string | null }>> {
  const displayName = input.displayName.trim();
  if (displayName.length > MAX_DISPLAY_NAME_LENGTH) {
    return actionFail(
      'invalid_input',
      `Display name must be ${MAX_DISPLAY_NAME_LENGTH} characters or fewer.`,
    );
  }
  let email: string | null | undefined;
  if (input.email !== undefined) {
    if (ctx.actor.channel.kind !== 'web') {
      return actionFail('policy_denied', 'Email can only be changed from the web app.');
    }
    const trimmed = input.email.trim();
    if (trimmed && !EMAIL_PATTERN.test(trimmed)) {
      return actionFail('invalid_input', 'Enter a valid email address.');
    }
    email = trimmed || null;
  }

  try {
    return await liveTx(ctx.db, ctx, async (tx) => {
      const updated = await tx.user.update({
        data: { displayName: displayName || null, ...(email === undefined ? {} : { email }) },
        select: { displayName: true, email: true },
        where: { id: ctx.actor.userId },
      });
      return actionOk(
        email === undefined
          ? { displayName: updated.displayName }
          : { displayName: updated.displayName, email: updated.email },
      );
    });
  } catch (err) {
    if (isUniqueViolation(err)) {
      return actionFail('conflict', 'That email is already used by another account.');
    }
    throw err;
  }
}
