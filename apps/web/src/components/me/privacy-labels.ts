import type { PrivacySettings } from '@ai-agents-observability/actions';

/** The privacy switches by name, for the form and for the audit log. */
export const PRIVACY_LABELS: Record<keyof PrivacySettings, string> = {
  allowJudgeAnalysis: 'Allow automated session evaluation',
  shareMetadataWithOrg: 'Share metadata with org',
  shareMetadataWithTeam: 'Share metadata with team',
  shareTranscriptsWithOrg: 'Share transcripts with org',
  shareTranscriptsWithTeam: 'Share transcripts with team',
};
