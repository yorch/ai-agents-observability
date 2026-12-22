'use server';
import { updateProfile } from '@ai-agents-observability/actions';
import { currentUser } from '@/lib/auth';
import { webActionCtx } from '@/lib/web-action-ctx';

export type ProfileUpdateResult = { ok: true } | { ok: false; error: string };

export async function saveProfile(formData: FormData): Promise<ProfileUpdateResult> {
  const user = await currentUser();
  if (!user) {
    return { error: 'Unauthorized', ok: false };
  }

  const displayName = (formData.get('displayName') as string | null)?.trim() ?? '';

  try {
    const out = await updateProfile(await webActionCtx(user.id), { displayName });
    if (!out.ok) {
      return { error: out.message, ok: false };
    }
  } catch {
    return { error: 'Failed to save. Please try again.', ok: false };
  }

  return { ok: true };
}
