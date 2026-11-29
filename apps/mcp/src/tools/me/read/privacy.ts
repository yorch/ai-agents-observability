import { listOwnHookTokens } from '@ai-agents-observability/queries/page-queries/me';
import { getVisibilityPolicy } from '@ai-agents-observability/queries/visibility';
import { meGetPrivacySettings, meListCliTokens } from '@ai-agents-observability/schemas';

import { defineTool } from '../../registry';
import { iso } from './shared';

/**
 * Column defaults of `visibility_policies` (packages/db/prisma/schema.prisma). A user with no
 * row has never changed a flag, so the defaults are the answer, not "unknown".
 */
const PRIVACY_DEFAULTS = {
  allowJudgeAnalysis: false,
  shareMetadataWithOrg: true,
  shareMetadataWithTeam: true,
  shareTranscriptsWithOrg: false,
  shareTranscriptsWithTeam: false,
};

export const meGetPrivacySettingsTool = defineTool(meGetPrivacySettings, async (ctx) => {
  const row = await getVisibilityPolicy(ctx.principal.userId);
  if (!row) {
    return { ...PRIVACY_DEFAULTS };
  }
  return {
    allowJudgeAnalysis: row.allowJudgeAnalysis,
    shareMetadataWithOrg: row.shareMetadataWithOrg,
    shareMetadataWithTeam: row.shareMetadataWithTeam,
    shareTranscriptsWithOrg: row.shareTranscriptsWithOrg,
    shareTranscriptsWithTeam: row.shareTranscriptsWithTeam,
  };
});

export const meListCliTokensTool = defineTool(meListCliTokens, async (ctx) => {
  const tokens = await listOwnHookTokens(ctx.principal.userId);
  return {
    items: tokens.map((t) => ({
      created_at: t.createdAt.toISOString(),
      expires_at: iso(t.expiresAt),
      // `auth_tokens` has no last-used column, so this is always null. Not "never used".
      last_used_at: null,
      revoked_at: iso(t.revokedAt),
      token_id: t.id,
    })),
  };
});
