'use server';
import { updatePrivacySettings } from '@ai-agents-observability/actions';
import { withActionResult } from '@/lib/action-result';
import { currentUser } from '@/lib/auth';
import { webActionCtx } from '@/lib/web-action-ctx';

// These are the settings that gate who can see the user's data — a failure
// here must never render as "Saved". The wrapper turns an unexpected throw
// into an inline error. Every real change is audited (PRIVACY_POLICY_CHANGED,
// in the same transaction) by the domain function.
export const savePrivacySettings = withActionResult(async (formData) => {
  const user = await currentUser();
  if (!user) {
    return { error: 'Your session has expired — sign in again to save.', ok: false };
  }

  const out = await updatePrivacySettings(await webActionCtx(user.id), {
    allowJudgeAnalysis: formData.get('allowJudgeAnalysis') === 'true',
    shareMetadataWithOrg: formData.get('shareMetadataWithOrg') === 'true',
    shareMetadataWithTeam: formData.get('shareMetadataWithTeam') === 'true',
    shareTranscriptsWithOrg: formData.get('shareTranscriptsWithOrg') === 'true',
    shareTranscriptsWithTeam: formData.get('shareTranscriptsWithTeam') === 'true',
  });
  if (!out.ok) {
    return { error: out.message, ok: false };
  }
  return { ok: true };
});
