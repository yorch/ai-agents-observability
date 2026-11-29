'use server';

import { revokeConsent, revokeFamily } from '@ai-agents-observability/oauth';
import { revalidatePath } from 'next/cache';

import { type ActionResult, withActionResult } from '@/lib/action-result';
import { currentUser } from '@/lib/auth';
import { isUuid } from '@/lib/oauth-consent';
import { getPrisma } from '@/lib/prisma';

const NOT_FOUND: ActionResult = {
  error: 'That connection was not found — refresh and try again.',
  ok: false,
};

/** Revoke one token family (one signed-in instance of a client). Owner-checked in packages/oauth. */
export const revokeConnectionFamily = withActionResult(async (formData) => {
  const user = await currentUser();
  if (!user) {
    return { error: 'Unauthorized', ok: false };
  }
  const familyId = formData.get('familyId');
  if (!isUuid(familyId)) {
    return NOT_FOUND;
  }
  const done = await revokeFamily(getPrisma(), { familyId, userId: user.id });
  if (!done) {
    return NOT_FOUND;
  }
  revalidatePath('/me/settings/connections');
  return { message: 'Revoked.', ok: true };
});

/** Revoke the user's consent for a client and every family derived from it. */
export const revokeConnectionClient = withActionResult(async (formData) => {
  const user = await currentUser();
  if (!user) {
    return { error: 'Unauthorized', ok: false };
  }
  const clientId = formData.get('clientId');
  if (!isUuid(clientId)) {
    return NOT_FOUND;
  }
  const db = getPrisma();
  const [consent, family] = await Promise.all([
    db.oAuthConsent.findFirst({
      select: { userId: true },
      where: { clientId, revokedAt: null, userId: user.id },
    }),
    db.oAuthToken.findFirst({
      select: { id: true },
      where: { clientId, revokedAt: null, userId: user.id },
    }),
  ]);
  if (!consent && !family) {
    return NOT_FOUND;
  }
  await revokeConsent(db, { clientId, userId: user.id });
  revalidatePath('/me/settings/connections');
  return { message: 'Access revoked.', ok: true };
});
