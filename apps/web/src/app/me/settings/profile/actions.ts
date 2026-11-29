'use server';
import { WEB_CHANNEL } from '@ai-agents-observability/access';
import { updateProfile, webActionPolicy } from '@ai-agents-observability/actions';
import { headers } from 'next/headers';

import { currentUser } from '@/lib/auth';
import { getPrisma } from '@/lib/prisma';
import { getRequestId } from '@/lib/request-context';
import { clientIp } from '@/lib/request-meta';

export type ProfileUpdateResult = { ok: true } | { ok: false; error: string };

export async function saveProfile(formData: FormData): Promise<ProfileUpdateResult> {
  const user = await currentUser();
  if (!user) {
    return { error: 'Unauthorized', ok: false };
  }

  const displayName = (formData.get('displayName') as string | null)?.trim() ?? '';
  const email = (formData.get('email') as string | null)?.trim() ?? '';

  let ip: string | null = null;
  let userAgent: string | null = null;
  try {
    const h = await headers();
    ip = clientIp(h);
    userAgent = h.get('user-agent');
  } catch {
    // outside a request scope: no request metadata
  }

  try {
    // Email is passed here because this is the web channel; the domain
    // function refuses it on any other channel.
    const out = await updateProfile(
      {
        actor: { channel: WEB_CHANNEL, userId: user.id },
        allRunsDb: () => {
          throw new Error('this action does not read across run kinds');
        },
        db: getPrisma(),
        meta: { ip, requestId: getRequestId(), userAgent },
        now: () => new Date(),
        policy: webActionPolicy(),
      },
      { displayName, email },
    );
    if (!out.ok) {
      return { error: out.message, ok: false };
    }
  } catch {
    return { error: 'Failed to save. Please try again.', ok: false };
  }

  return { ok: true };
}
