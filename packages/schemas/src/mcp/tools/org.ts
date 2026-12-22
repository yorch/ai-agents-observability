// `org_*` tools (design 4.2): org aggregates (`org:read`, role `viewer`) and the tier-2
// `org:sessions` tools (admin, or an active access grant).

import { z } from 'zod';

import { AGENT_TYPES } from '../../agent-registry';
import { read } from '../builders';
import {
  AgentTypeInput,
  cursorInput,
  limitInput,
  maxBytesInput,
  Panel,
  PanelWithExtras,
  pageOf,
  RangeSchema,
  ReportFormatSchema,
  ReportOutput,
  repoInput,
  SearchExcerpt,
  SessionDetail,
  SessionSummary,
  sessionFilterFields,
  sessionIdInput,
  sessionIncludeInput,
  skillKindInput,
  skillNameInput,
  TranscriptPage,
} from '../common';
import { idString, numericString, untrusted } from '../untrusted';

export const ORG_METRIC_VIEWS = [
  'adoption',
  'agents',
  'benchmarks',
  'delivery',
  'governance',
  'knowledge',
  'mcp',
  'models',
  'prompts',
  'quality',
  'roi',
  'security',
  'skills',
  'skill_detail',
  'tools',
  'trends',
  'cost_duration',
] as const;

export const orgGetOverview = read({
  access: 'viewer',
  description:
    'Org dashboard data. Never registers projections (read-only). Admin-only extras are included only for an org admin.',
  input: z.strictObject({ range: RangeSchema }),
  name: 'org_get_overview',
  output: z.object({ panels: z.array(Panel), range: RangeSchema }),
  rate: 'expensive',
  scopes: ['org:read'],
  title: 'Get org overview',
});

export const orgGetMetrics = read({
  access: 'viewer',
  description:
    'One org metrics panel. `benchmarks` shows per-team detail only to an org admin. Numbers about fewer than 3 developers are hidden unless you are an org admin with org:sessions, and only then can `trends` and `cost_duration` be filtered by `repo`. A pull request cost (`delivery`, `roi`, `quality`) includes every linked session, also from people who do not share. `skill_detail` requires `kind` and `name`. `extra_panels` carries the totals and lists that go with the main table.',
  input: z
    .strictObject({
      agent_type: AgentTypeInput.optional(),
      kind: skillKindInput.optional(),
      name: skillNameInput.optional(),
      range: RangeSchema,
      repo: repoInput.optional(),
      view: z.enum(ORG_METRIC_VIEWS).describe('Which panel.'),
    })
    .refine((v) => v.view !== 'skill_detail' || (v.kind !== undefined && v.name !== undefined), {
      message: 'skill_detail requires kind and name',
    }),
  name: 'org_get_metrics',
  output: PanelWithExtras,
  rate: 'expensive',
  scopes: ['org:read'],
  title: 'Get org metrics',
});

export const orgGetReport = read({
  access: 'viewer',
  description: 'Org report as json, markdown or csv.',
  input: z.strictObject({ format: ReportFormatSchema, range: RangeSchema }),
  name: 'org_get_report',
  output: ReportOutput,
  rate: 'expensive',
  scopes: ['org:read'],
  title: 'Get org report',
});

export const orgListTeams = read({
  access: 'viewer',
  description: 'Teams in the organisation.',
  input: z.strictObject({}),
  name: 'org_list_teams',
  output: z.object({
    items: z.array(z.object({ members: z.number().int(), name: untrusted(), slug: untrusted() })),
  }),
  scopes: ['org:read'],
  title: 'List org teams',
});

export const orgSimulateModelRouting = read({
  access: 'viewer',
  description:
    'Estimate savings from moving a share of work between models. A pure estimate; changes nothing.',
  input: z.strictObject({
    agent_type: z.enum(AGENT_TYPES).describe('The coding agent the models belong to.'),
    from: z.string().min(1).max(200).describe('Model the work runs on now.'),
    range: RangeSchema,
    share: z.number().min(0).max(1).describe('Share of the work to move, from 0 to 1.'),
    to: z.string().min(1).max(200).describe('Model to move the work to.'),
  }),
  name: 'org_simulate_model_routing',
  output: z.object({
    current_spend_usd: numericString(),
    estimated_savings_ratio: z.number(),
    estimated_savings_usd: numericString(),
    rows: Panel,
  }),
  rate: 'expensive',
  scopes: ['org:read'],
  title: 'Simulate model routing',
});

const { mode: _mode, status: _status, ...searchFilterFields } = sessionFilterFields;

export const orgSearchSessions = read({
  access: 'viewer',
  description:
    'Search sessions across the org. Individual rows need the org admin role and the org:sessions scope, and only they can be filtered; without both the result is unfiltered org totals.',
  input: z.strictObject({
    ...searchFilterFields,
    cursor: cursorInput,
    limit: limitInput(50),
    query: z
      .string()
      .min(1)
      .max(200)
      .optional()
      .describe('A ticket key such as PROJ-123. For text use org_search_transcripts.'),
  }),
  name: 'org_search_sessions',
  output: z.object({
    aggregates: Panel.optional(),
    mode: z.enum(['individual', 'aggregate']),
    sessions: pageOf(SessionSummary).optional(),
  }),
  rate: 'expensive',
  scopes: ['org:read'],
  title: 'Search org sessions',
});

export const orgSearchTranscripts = read({
  access: 'admin',
  audit: { action: 'VIEW_TRANSCRIPT' },
  description:
    "Search other users' transcripts (org admin only). Audited per distinct session returned; limited to 200 calls per user per day.",
  input: z.strictObject({
    limit: limitInput(20, 10),
    query: z.string().min(1).max(200).describe('Words to search for.'),
  }),
  name: 'org_search_transcripts',
  output: z.object({ items: z.array(SearchExcerpt), truncated: z.boolean() }),
  rate: 'expensive',
  // Deviation from the design table (org:read only): excerpts of OTHER users' transcripts are
  // exactly what `org:sessions` exists to gate, and a tier-1 scope must not front them.
  scopes: ['org:read', 'org:sessions'],
  tier: 2,
  title: 'Search org transcripts',
});

export const orgGetSession = read({
  access: 'org_session',
  audit: { action: 'VIEW_SESSION' },
  description:
    "Another user's session detail, for an org admin or the holder of an active access grant.",
  input: z.strictObject({ include: sessionIncludeInput, session_id: sessionIdInput }),
  name: 'org_get_session',
  output: SessionDetail,
  scopes: ['org:sessions'],
  tier: 2,
  title: 'Get org session',
});

export const orgCompareSessions = read({
  access: 'org_session',
  audit: { action: 'VIEW_SESSION' },
  description: 'Compare two to four sessions. Each session is checked and audited individually.',
  input: z.strictObject({
    session_ids: z.array(sessionIdInput).min(2).max(4).describe('Two to four different sessions.'),
  }),
  name: 'org_compare_sessions',
  output: z.object({
    deltas: Panel,
    sessions: z.array(z.object({ detail: SessionDetail, session_id: idString() })),
    tool_mix: Panel.optional(),
  }),
  scopes: ['org:sessions'],
  tier: 2,
  title: 'Compare org sessions',
});

export const orgGetSessionTranscript = read({
  access: 'org_session',
  audit: { action: 'VIEW_TRANSCRIPT' },
  description:
    "A page of another user's transcript. The admin path needs the owner's org transcript opt-in or a justification; the grant path needs neither.",
  input: z.strictObject({
    cursor: cursorInput,
    justification: z
      .string()
      .min(10)
      .max(1000)
      .optional()
      .describe(
        'Why you need this transcript. Recorded in the audit log, where the owner can read it.',
      ),
    max_bytes: maxBytesInput,
    session_id: sessionIdInput,
  }),
  name: 'org_get_session_transcript',
  output: TranscriptPage,
  rate: 'transcript',
  scopes: ['org:sessions'],
  tier: 2,
  title: 'Get org session transcript',
});

export const ORG_TOOLS = [
  orgGetOverview,
  orgGetMetrics,
  orgGetReport,
  orgListTeams,
  orgSimulateModelRouting,
  orgSearchSessions,
  orgSearchTranscripts,
  orgGetSession,
  orgCompareSessions,
  orgGetSessionTranscript,
] as const;
