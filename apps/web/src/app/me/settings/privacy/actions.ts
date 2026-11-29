'use server';
import { WEB_CHANNEL } from '@ai-agents-observability/access';
import { updatePrivacySettings, webActionPolicy } from '@ai-agents-observability/actions';
import { headers } from 'next/headers';

import { withActionResult } from '@/lib/action-result';
import { currentUser } from '@/lib/auth';
import { getPrisma } from '@/lib/prisma';
import { getRequestId } from '@/lib/request-context';
import { clientIp } from '@/lib/request-meta';

// These are the settings that gate who can see the user's data — a failure
// here must never render as "Saved". The wrapper turns an unexpected throw
// into an inline error. Every real change is audited (PRIVACY_POLICY_CHANGED,
// in the same transaction) by the domain function.
export const savePrivacySettings = withActionResult(async (formData) => {
  const user = await currentUser();
  if (!user) {
    return { error: 'Your session has expired — sign in again to save.', ok: false };
  }

  let ip: string | null = null;
  let userAgent: string | null = null;
  try {
    const h = await headers();
    ip = clientIp(h);
    userAgent = h.get('user-agent');
  } catch {
    // outside a request scope: no request metadata
  }

  const out = await updatePrivacySettings(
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
    {
      allowJudgeAnalysis: formData.get('allowJudgeAnalysis') === 'true',
      shareMetadataWithOrg: formData.get('shareMetadataWithOrg') === 'true',
      shareMetadataWithTeam: formData.get('shareMetadataWithTeam') === 'true',
      shareTranscriptsWithOrg: formData.get('shareTranscriptsWithOrg') === 'true',
      shareTranscriptsWithTeam: formData.get('shareTranscriptsWithTeam') === 'true',
    },
  );
  if (!out.ok) {
    return { error: out.message, ok: false };
  }
  return { ok: true };
});
