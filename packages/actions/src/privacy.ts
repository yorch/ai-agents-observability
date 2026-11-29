import { auditInTx } from '@ai-agents-observability/access';
import { AuditAction } from '@ai-agents-observability/db';

import type { ActionCtx } from './ctx';
import { type ActionOutcome, actionOk } from './errors';
import { liveTx } from './roles';

export const PRIVACY_KEYS = [
  'shareMetadataWithTeam',
  'shareMetadataWithOrg',
  'shareTranscriptsWithTeam',
  'shareTranscriptsWithOrg',
  'allowJudgeAnalysis',
] as const;

export type PrivacySettings = Record<(typeof PRIVACY_KEYS)[number], boolean>;
export type PrivacyUpdate = Partial<PrivacySettings>;

/** Column defaults, used as the "before" image when the user has no policy row yet. */
export const PRIVACY_DEFAULTS: PrivacySettings = {
  allowJudgeAnalysis: false,
  shareMetadataWithOrg: true,
  shareMetadataWithTeam: true,
  shareTranscriptsWithOrg: false,
  shareTranscriptsWithTeam: false,
};

export type PrivacyResult = { after: PrivacySettings; before: PrivacySettings; changed: boolean };

/**
 * Updates the actor's own visibility policy. This setting gates who can read
 * the user's metadata and transcripts, and whether the judge may read them, so
 * every real change writes a `PRIVACY_POLICY_CHANGED` row in the same
 * transaction with the before/after image in `justification` (it was unaudited
 * before M10c). A save that changes nothing writes no row.
 */
export async function updatePrivacySettings(
  ctx: ActionCtx,
  input: PrivacyUpdate,
): Promise<ActionOutcome<PrivacyResult>> {
  const userId = ctx.actor.userId;
  const updates: PrivacyUpdate = {};
  for (const k of PRIVACY_KEYS) {
    const v = input[k];
    if (typeof v === 'boolean') {
      updates[k] = v;
    }
  }

  const outcome = await liveTx(ctx.db, ctx, async (tx) => {
    const row = await tx.visibilityPolicy.findUnique({ where: { userId } });
    const before: PrivacySettings = { ...PRIVACY_DEFAULTS };
    if (row) {
      for (const k of PRIVACY_KEYS) {
        before[k] = row[k];
      }
    }
    const after: PrivacySettings = { ...before, ...updates };
    const changes = PRIVACY_KEYS.filter((k) => before[k] !== after[k]).map(
      (k) => `${k}: ${before[k]} -> ${after[k]}`,
    );

    await tx.visibilityPolicy.upsert({
      create: { ...after, userId },
      update: updates,
      where: { userId },
    });

    if (changes.length > 0) {
      await auditInTx(
        tx,
        {
          action: AuditAction.PRIVACY_POLICY_CHANGED,
          actorUserId: userId,
          justification: JSON.stringify({ after, before, changes }),
          targetUserId: userId,
        },
        ctx.meta,
        ctx.actor.channel,
      );
    }
    return actionOk({ after, before, changed: changes.length > 0 });
  });
  return outcome;
}
