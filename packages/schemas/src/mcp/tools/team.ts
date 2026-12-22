// `team_*` tools (design 4.2). `team` is the GitHub team slug. Visibility ids come from
// the server (resolveTeamVisibility), never from arguments.
//
// Tools marked "ind" read individual-level data. When an ORG_ADMIN reaches them through
// the admin bypass (not an active lead of the team) they additionally need `org:sessions`
// (`adminBypassScopes`), so a team-only token cannot read individuals through the bypass.

import { z } from 'zod';

import { read } from '../builders';
import {
  cursorInput,
  limitInput,
  maxBytesInput,
  Panel,
  PersonRef,
  pageOf,
  RangeSchema,
  ReportFormatSchema,
  ReportOutput,
  repoInput,
  SessionDetail,
  SessionSummary,
  sessionFilterFields,
  sessionIdInput,
  sessionIncludeInput,
  skillKindInput,
  skillNameInput,
  slugInput,
  TEAM_ROLES,
  TranscriptPage,
} from '../common';
import { idString, isoDateTime, numericString, untrusted, untrustedOrNull } from '../untrusted';
import { TREND_VIEWS } from './me';

const team = slugInput;
/** A member is named by GitHub login, or by user id when the account has none (password accounts). */
const memberInput = z
  .string()
  .min(1)
  .max(100)
  .describe('The member: login from team_get_roster, or user_id when login is null.');
const IND_BYPASS = ['org:sessions'] as const;

export const TEAM_METRIC_VIEWS = [
  'adoption',
  'agents',
  'tools',
  'skills',
  'skill_detail',
  'mcp',
  'prs',
  'routing',
] as const;

export const teamList = read({
  access: 'lead',
  description: 'Teams you lead (all teams for an org admin). Names and slugs only.',
  input: z.strictObject({}),
  name: 'team_list',
  output: z.object({
    items: z.array(
      z.object({ name: untrusted(), role: z.enum(TEAM_ROLES).nullable(), slug: untrusted() }),
    ),
  }),
  scopes: ['team:read'],
  title: 'List my teams',
});

export const teamGetOverview = read({
  access: 'lead',
  description:
    'Team overview: summary and delta, model mix, effectiveness, oversight, routing recommendations.',
  input: z.strictObject({ range: RangeSchema, team }),
  name: 'team_get_overview',
  output: z.object({ panels: z.array(Panel), range: RangeSchema, team: untrusted() }),
  rate: 'expensive',
  scopes: ['team:read'],
  title: 'Get team overview',
});

export const teamGetMetrics = read({
  access: 'lead',
  description:
    'One team metrics panel. `skill_detail` requires `kind` and `name`. In `prs`, a cost includes every linked session, also from people outside the team or who do not share.',
  input: z
    .strictObject({
      kind: skillKindInput.optional(),
      name: skillNameInput.optional(),
      range: RangeSchema,
      team,
      view: z.enum(TEAM_METRIC_VIEWS).describe('Which panel.'),
    })
    .refine((v) => v.view !== 'skill_detail' || (v.kind !== undefined && v.name !== undefined), {
      message: 'skill_detail requires kind and name',
    }),
  name: 'team_get_metrics',
  output: Panel,
  rate: 'expensive',
  scopes: ['team:read'],
  title: 'Get team metrics',
});

export const teamGetTrends = read({
  access: 'lead',
  description: 'Team trend series: trends, heatmap, concurrency or cost versus duration.',
  input: z.strictObject({
    range: RangeSchema,
    repo: repoInput.optional(),
    team,
    view: z.enum(TREND_VIEWS).describe('Which series.'),
  }),
  name: 'team_get_trends',
  output: Panel,
  rate: 'expensive',
  scopes: ['team:read'],
  title: 'Get team trends',
});

export const teamGetReport = read({
  access: 'lead',
  description: 'Team report as json, markdown or csv.',
  input: z.strictObject({ format: ReportFormatSchema, range: RangeSchema, team }),
  name: 'team_get_report',
  output: ReportOutput,
  rate: 'expensive',
  scopes: ['team:read'],
  title: 'Get team report',
});

export const teamGetRoster = read({
  access: 'lead',
  adminBypassScopes: IND_BYPASS,
  audit: { action: 'EXPORT_TEAM' },
  description: 'Team roster with per-member totals (individual level). Audited as a team export.',
  input: z.strictObject({ cursor: cursorInput, limit: limitInput(100), team }),
  name: 'team_get_roster',
  output: pageOf(
    z.object({
      cost_usd: numericString(),
      display_name: untrustedOrNull(),
      joined_at: isoDateTime().nullable(),
      login: untrustedOrNull(),
      role: z.enum(TEAM_ROLES),
      sessions: z.number().int(),
      user_id: idString(),
    }),
  ),
  scopes: ['team:read'],
  title: 'Get team roster',
});

export const teamListSessions = read({
  access: 'lead',
  adminBypassScopes: IND_BYPASS,
  description: 'Sessions of the team members who share metadata with the team (individual level).',
  input: z.strictObject({
    ...sessionFilterFields,
    cursor: cursorInput,
    limit: limitInput(50),
    team,
  }),
  name: 'team_list_sessions',
  output: pageOf(SessionSummary),
  scopes: ['team:read'],
  title: 'List team sessions',
});

export const teamGetMember = read({
  access: 'lead',
  adminBypassScopes: IND_BYPASS,
  audit: { action: 'VIEW_SESSION' },
  description:
    "One team member's totals and sessions (individual level). Requires the member's stats to be visible.",
  input: z.strictObject({
    cursor: cursorInput,
    limit: limitInput(50),
    login: memberInput,
    team,
  }),
  name: 'team_get_member',
  output: z.object({
    member: PersonRef,
    sessions: pageOf(SessionSummary),
    totals: Panel,
  }),
  scopes: ['team:read'],
  title: 'Get team member',
});

export const teamGetSession = read({
  access: 'lead',
  adminBypassScopes: IND_BYPASS,
  audit: { action: 'VIEW_SESSION' },
  description:
    'A session of an active team member whose metadata is shared with the team (individual level).',
  input: z.strictObject({ include: sessionIncludeInput, session_id: sessionIdInput, team }),
  name: 'team_get_session',
  output: SessionDetail,
  scopes: ['team:read'],
  title: 'Get team session',
});

export const teamGetMemberSessionTranscript = read({
  access: 'lead_strict',
  audit: { action: 'VIEW_TRANSCRIPT' },
  description:
    "A page of a team member's transcript. Only a LEAD or MAINTAINER of the team (no admin bypass), and only where the member shares transcripts with the team.",
  input: z.strictObject({
    cursor: cursorInput,
    login: memberInput,
    max_bytes: maxBytesInput,
    session_id: sessionIdInput,
    team,
  }),
  name: 'team_get_member_session_transcript',
  output: TranscriptPage,
  rate: 'transcript',
  scopes: ['team:transcripts'],
  tier: 2,
  title: 'Get team member transcript',
});

export const teamListActiveSessions = read({
  access: 'lead',
  adminBypassScopes: IND_BYPASS,
  audit: { action: 'VIEW_SESSION' },
  description:
    'Currently active sessions of the team (polling replacement for the live stream; at most one call per 10 seconds per team).',
  input: z.strictObject({ team }),
  name: 'team_list_active_sessions',
  output: z.object({ items: z.array(SessionSummary), polled_at: isoDateTime() }),
  scopes: ['team:read'],
  title: 'List active team sessions',
});

export const TEAM_TOOLS = [
  teamList,
  teamGetOverview,
  teamGetMetrics,
  teamGetTrends,
  teamGetReport,
  teamGetRoster,
  teamListSessions,
  teamGetMember,
  teamGetSession,
  teamGetMemberSessionTranscript,
  teamListActiveSessions,
] as const;
