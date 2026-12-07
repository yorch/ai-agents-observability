// `me_*` tools (design 4.2): reads need `me:read`; writes are per-tool.

import { z } from 'zod';

import { read, write } from '../builders';
import {
  confirmFields,
  cursorInput,
  limitInput,
  maxBytesInput,
  ORG_ROLES,
  Panel,
  PR_STATES,
  PullRequestRollup,
  pageOf,
  RangeSchema,
  ReportFormatSchema,
  ReportOutput,
  RUBRIC_OUTCOME_VALUES,
  RUBRIC_SHAPE_VALUES,
  repoInput,
  SENTIMENTS,
  SearchExcerpt,
  SessionDetail,
  SessionSummary,
  sessionFilterFields,
  sessionIncludeInput,
  TargetResult,
  TEAM_ROLES,
  TranscriptPage,
  uuidInput,
  writeResult,
} from '../common';
import { SCOPES } from '../scopes';
import { idString, isoDateTime, labelString, untrusted, untrustedOrNull } from '../untrusted';

// ── reads ────────────────────────────────────────────────────────────────────

export const meGetProfile = read({
  access: 'any',
  description:
    'Your profile: identity, org role, active teams, the OAuth scopes this token holds, and the tools you can currently call.',
  input: z.object({}),
  name: 'me_get_profile',
  output: z.object({
    display_name: untrustedOrNull(),
    effective_tools: z.array(labelString()),
    email: untrusted(),
    granted_scopes: z.array(z.enum(SCOPES)),
    org_role: z.enum(ORG_ROLES),
    teams: z.array(z.object({ name: untrusted(), role: z.enum(TEAM_ROLES), slug: untrusted() })),
    user_id: idString(),
  }),
  scopes: ['me:read'],
  title: 'Get my profile',
});

export const meGetUsageSummary = read({
  access: 'any',
  description:
    'Your usage summary for a range: spend, sessions, model mix, top tools and oversight.',
  input: z.object({ range: RangeSchema }),
  name: 'me_get_usage_summary',
  output: z.object({ panels: z.array(Panel), range: RangeSchema }),
  scopes: ['me:read'],
  title: 'Get my usage summary',
});

export const meListSessions = read({
  access: 'any',
  description: 'Your sessions, newest first, with optional filters. Includes repo facets.',
  input: z.object({
    ...sessionFilterFields,
    cursor: cursorInput,
    limit: limitInput(50),
  }),
  name: 'me_list_sessions',
  output: pageOf(SessionSummary).extend({ repo_facets: z.array(untrusted()).optional() }),
  scopes: ['me:read'],
  title: 'List my sessions',
});

export const meGetSession = read({
  access: 'owner',
  description: 'Detail for one of your sessions. `include` selects optional sections.',
  input: z.object({ include: sessionIncludeInput, session_id: uuidInput }),
  name: 'me_get_session',
  output: SessionDetail,
  scopes: ['me:read'],
  title: 'Get my session',
});

export const meGetSessionTranscript = read({
  access: 'owner',
  description:
    'A redacted page of your own session transcript, parsed to turns (at most 64 KiB per page).',
  input: z.object({ cursor: cursorInput, max_bytes: maxBytesInput, session_id: uuidInput }),
  name: 'me_get_session_transcript',
  output: TranscriptPage,
  rate: 'transcript',
  scopes: ['me:read'],
  title: 'Get my session transcript',
});

export const meSearchTranscripts = read({
  access: 'any',
  description: 'Full-text search across your own transcripts. Returns excerpts.',
  input: z.object({ limit: limitInput(20, 10), query: z.string().min(1).max(200) }),
  name: 'me_search_transcripts',
  output: z.object({ items: z.array(SearchExcerpt), truncated: z.boolean() }),
  rate: 'expensive',
  scopes: ['me:read'],
  title: 'Search my transcripts',
});

export const ME_INSIGHT_VIEWS = [
  'skills',
  'skill_sequences',
  'tools',
  'mcp',
  'models',
  'continuity',
  'recommendations',
  'effectiveness',
  'cache',
  'slash_commands',
  'subagents',
  'notifications',
  'attribution',
] as const;

export const meGetInsights = read({
  access: 'any',
  description:
    'One of your insights panels (skills, tools, models, cache, effectiveness and so on).',
  input: z.object({ range: RangeSchema, view: z.enum(ME_INSIGHT_VIEWS) }),
  name: 'me_get_insights',
  output: Panel,
  rate: 'expensive',
  scopes: ['me:read'],
  title: 'Get my insights',
});

export const TREND_VIEWS = ['trends', 'heatmap', 'concurrency', 'cost_duration'] as const;

export const meGetTrends = read({
  access: 'any',
  description: 'Your trend series: trends, heatmap, concurrency or cost versus duration.',
  input: z.object({ range: RangeSchema, repo: repoInput.optional(), view: z.enum(TREND_VIEWS) }),
  name: 'me_get_trends',
  output: Panel,
  rate: 'expensive',
  scopes: ['me:read'],
  title: 'Get my trends',
});

export const meGetReport = read({
  access: 'any',
  description: 'Your usage digest as json, markdown or csv.',
  input: z.object({ format: ReportFormatSchema, range: RangeSchema }),
  name: 'me_get_report',
  output: ReportOutput,
  rate: 'expensive',
  scopes: ['me:read'],
  title: 'Get my report',
});

export const meListPullRequests = read({
  access: 'any',
  description: 'Pull requests linked to your sessions, with cost rollups.',
  input: z.object({
    cursor: cursorInput,
    limit: limitInput(50),
    state: z.enum(PR_STATES).optional(),
  }),
  name: 'me_list_pull_requests',
  output: pageOf(PullRequestRollup),
  scopes: ['me:read'],
  title: 'List my pull requests',
});

export const meGetPullRequest = read({
  access: 'any',
  description: 'One pull request with the sessions linked to it.',
  input: z.object({ number: z.number().int().min(1), repo: repoInput }),
  name: 'me_get_pull_request',
  output: z.object({
    pull_request: PullRequestRollup,
    sessions: z.array(SessionSummary),
    truncated: z.boolean(),
  }),
  scopes: ['me:read'],
  title: 'Get my pull request',
});

export const meGetAuditLog = read({
  access: 'any',
  description:
    'Who viewed your data: audit rows where you are the subject, including the MCP client used.',
  input: z.object({ cursor: cursorInput, limit: limitInput(50) }),
  name: 'me_get_audit_log',
  output: pageOf(
    z.object({
      action: labelString(),
      // null for a system-written row (no actor recorded), as the web audit page shows it.
      actor: z.object({ display_name: untrustedOrNull(), user_id: idString() }).nullable(),
      at: isoDateTime(),
      id: idString(),
      justification: untrustedOrNull(),
      target_session_id: idString().nullable(),
      via: untrustedOrNull(),
    }),
  ),
  scopes: ['me:read'],
  title: 'Get my audit log',
});

export const PrivacySettings = z.object({
  allowJudgeAnalysis: z.boolean(),
  shareMetadataWithOrg: z.boolean(),
  shareMetadataWithTeam: z.boolean(),
  shareTranscriptsWithOrg: z.boolean(),
  shareTranscriptsWithTeam: z.boolean(),
});

export const meGetPrivacySettings = read({
  access: 'any',
  description: 'Your five privacy flags.',
  input: z.object({}),
  name: 'me_get_privacy_settings',
  output: PrivacySettings,
  scopes: ['me:read'],
  title: 'Get my privacy settings',
});

export const meListCliTokens = read({
  access: 'any',
  description: 'Metadata of your CLI (hook) tokens. Never returns a secret.',
  input: z.object({}),
  name: 'me_list_cli_tokens',
  output: z.object({
    items: z.array(
      z.object({
        created_at: isoDateTime(),
        expires_at: isoDateTime().nullable(),
        last_used_at: isoDateTime().nullable(),
        revoked_at: isoDateTime().nullable(),
        token_id: idString(),
      }),
    ),
  }),
  scopes: ['me:read'],
  title: 'List my CLI tokens',
});

// ── writes ───────────────────────────────────────────────────────────────────

export const meUpdateProfile = write({
  access: 'any',
  auditAction: null,
  auditDeferred: 'web saveProfile writes no audit row; parity, deferred (design section 10, F22)',
  description:
    'Change your display name (at most 5 changes per day). The email address cannot be changed over MCP.',
  idempotent: true,
  input: z.object({ ...confirmFields, display_name: z.string().trim().min(1).max(120) }),
  name: 'me_update_profile',
  output: writeResult(z.object({ display_name: untrusted() })),
  scopes: ['me:write'],
  tier: 1,
  title: 'Update my display name',
});

export const meSubmitSessionFeedback = write({
  access: 'owner',
  auditAction: null,
  auditDeferred: 'web submitSessionFeedback writes no audit row; parity',
  description: 'Set or clear your feedback on one of your sessions. All-empty fields clear it.',
  idempotent: true,
  input: z.object({
    ...confirmFields,
    note: z.string().max(2000).optional(),
    rubric_shape: z.enum(RUBRIC_SHAPE_VALUES).optional(),
    sentiment: z.enum(SENTIMENTS).optional(),
    session_id: uuidInput,
    task_outcome: z.enum(RUBRIC_OUTCOME_VALUES).optional(),
  }),
  name: 'me_submit_session_feedback',
  output: writeResult(TargetResult),
  scopes: ['me:write'],
  tier: 1,
  title: 'Submit session feedback',
});

const prLinkInput = z.object({
  ...confirmFields,
  number: z.number().int().min(1),
  repo: repoInput,
  session_id: uuidInput,
});

export const meLinkSessionPullRequest = write({
  access: 'owner',
  auditAction: null,
  auditDeferred: 'web linkSessionPR writes no audit row; parity',
  description: 'Link one of your sessions to a pull request. This changes PR cost attribution.',
  idempotent: true,
  input: prLinkInput,
  name: 'me_link_session_pull_request',
  output: writeResult(TargetResult),
  scopes: ['me:write'],
  tier: 1,
  title: 'Link session to pull request',
});

export const meUnlinkSessionPullRequest = write({
  access: 'owner',
  auditAction: null,
  auditDeferred: 'web unlinkSessionPR writes no audit row; deferred (design section 10, F22)',
  description: 'Remove the link between one of your sessions and a pull request.',
  destructive: true,
  idempotent: true,
  input: prLinkInput,
  name: 'me_unlink_session_pull_request',
  output: writeResult(TargetResult),
  scopes: ['me:write'],
  tier: 1,
  title: 'Unlink session from pull request',
});

export const meUpdatePrivacySettings = write({
  access: 'any',
  auditAction: 'PRIVACY_POLICY_CHANGED',
  description: 'Change your privacy flags. Omitted flags are left as they are.',
  idempotent: true,
  input: z.object({
    ...confirmFields,
    allowJudgeAnalysis: z.boolean().optional(),
    shareMetadataWithOrg: z.boolean().optional(),
    shareMetadataWithTeam: z.boolean().optional(),
    shareTranscriptsWithOrg: z.boolean().optional(),
    shareTranscriptsWithTeam: z.boolean().optional(),
  }),
  name: 'me_update_privacy_settings',
  output: writeResult(PrivacySettings),
  scopes: ['me:privacy'],
  tier: 2,
  title: 'Update my privacy settings',
});

export const meShareSession = write({
  access: 'owner',
  auditAction: 'GRANT_APPROVED',
  description:
    'Share one of your sessions (including its transcript) with a recipient by email for 1, 7 or 30 days.',
  idempotent: false,
  input: z.object({
    ...confirmFields,
    days: z.union([z.literal(1), z.literal(7), z.literal(30)]),
    recipient_email: z.string().email().max(320),
    session_id: uuidInput,
  }),
  name: 'me_share_session',
  output: writeResult(z.object({ expires_at: isoDateTime(), grant_id: idString() })),
  scopes: ['me:privacy'],
  tier: 2,
  title: 'Share a session',
});

export const meRevokeSessionShare = write({
  access: 'owner',
  auditAction: 'GRANT_REVOKED',
  description: 'Revoke a share of one of your sessions, by grant id or by grantee.',
  destructive: true,
  idempotent: true,
  input: z
    .object({
      ...confirmFields,
      grant_id: uuidInput.optional(),
      grantee_user_id: uuidInput.optional(),
      session_id: uuidInput,
    })
    .refine((v) => (v.grant_id === undefined) !== (v.grantee_user_id === undefined), {
      message: 'Provide exactly one of grant_id or grantee_user_id',
    }),
  name: 'me_revoke_session_share',
  output: writeResult(TargetResult),
  scopes: ['me:privacy'],
  tier: 2,
  title: 'Revoke a session share',
});

export const meRevokeCliToken = write({
  access: 'owner',
  auditAction: 'HOOK_TOKEN_REVOKED',
  description:
    'Revoke one of your CLI tokens. The CLI stops sending telemetry until re-authenticated in the browser.',
  destructive: true,
  idempotent: true,
  input: z.object({ ...confirmFields, token_id: uuidInput }),
  name: 'me_revoke_cli_token',
  output: writeResult(TargetResult),
  scopes: ['me:destructive'],
  tier: 2,
  title: 'Revoke a CLI token',
});

export const DELETE_CONFIRM_PHRASE = 'DELETE MY DATA' as const;

export const meRequestAccountDeletion = write({
  access: 'any',
  auditAction: 'DELETE_REQUEST',
  description: 'Queue erasure of your account data. Irreversible.',
  destructive: true,
  idempotent: true,
  input: z.object({
    ...confirmFields,
    confirm_phrase: z.literal(DELETE_CONFIRM_PHRASE),
    reason: z.string().max(500).optional(),
  }),
  name: 'me_request_account_deletion',
  output: writeResult(z.object({ queued_at: isoDateTime() })),
  scopes: ['me:destructive'],
  tier: 2,
  title: 'Request account deletion',
});

export const ME_READ_TOOLS = [
  meGetProfile,
  meGetUsageSummary,
  meListSessions,
  meGetSession,
  meGetSessionTranscript,
  meSearchTranscripts,
  meGetInsights,
  meGetTrends,
  meGetReport,
  meListPullRequests,
  meGetPullRequest,
  meGetAuditLog,
  meGetPrivacySettings,
  meListCliTokens,
] as const;

export const ME_WRITE_TOOLS = [
  meUpdateProfile,
  meSubmitSessionFeedback,
  meLinkSessionPullRequest,
  meUnlinkSessionPullRequest,
  meUpdatePrivacySettings,
  meShareSession,
  meRevokeSessionShare,
  meRevokeCliToken,
  meRequestAccountDeletion,
] as const;
