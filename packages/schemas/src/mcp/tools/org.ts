// `org_*` tools (design 4.2): org aggregates (`org:read`, role `viewer`) and the tier-2
// `org:sessions` tools (admin, or an active access grant).

import { z } from 'zod';

import { read } from '../builders';
import {
  AgentTypeInput,
  cursorInput,
  limitInput,
  maxBytesInput,
  Panel,
  pageOf,
  RangeSchema,
  ReportFormatSchema,
  ReportOutput,
  repoInput,
  SearchExcerpt,
  SessionDetail,
  SessionSummary,
  sessionFilterFields,
  sessionIncludeInput,
  TranscriptPage,
  uuidInput,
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
  input: z.object({ range: RangeSchema }),
  name: 'org_get_overview',
  output: z.object({ panels: z.array(Panel), range: RangeSchema }),
  rate: 'expensive',
  scopes: ['org:read'],
  title: 'Get org overview',
});

export const orgGetMetrics = read({
  access: 'viewer',
  description:
    'One org metrics panel. `benchmarks` shows per-team detail only to an org admin. `skill_detail` requires `kind` and `name`.',
  input: z
    .object({
      agent_type: AgentTypeInput.optional(),
      kind: z.string().min(1).max(64).optional(),
      name: z.string().min(1).max(200).optional(),
      range: RangeSchema,
      repo: repoInput.optional(),
      view: z.enum(ORG_METRIC_VIEWS),
    })
    .refine((v) => v.view !== 'skill_detail' || (v.kind !== undefined && v.name !== undefined), {
      message: 'skill_detail requires kind and name',
    }),
  name: 'org_get_metrics',
  output: Panel,
  rate: 'expensive',
  scopes: ['org:read'],
  title: 'Get org metrics',
});

export const orgGetReport = read({
  access: 'viewer',
  description: 'Org report as json, markdown or csv.',
  input: z.object({ format: ReportFormatSchema, range: RangeSchema }),
  name: 'org_get_report',
  output: ReportOutput,
  rate: 'expensive',
  scopes: ['org:read'],
  title: 'Get org report',
});

export const orgListTeams = read({
  access: 'viewer',
  description: 'Teams in the organisation.',
  input: z.object({}),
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
  input: z.object({
    agent_type: AgentTypeInput.optional(),
    from: z.string().min(1).max(200).optional(),
    range: RangeSchema,
    share: z.number().min(0).max(1),
    to: z.string().min(1).max(200).optional(),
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

export const orgSearchSessions = read({
  access: 'viewer',
  description:
    'Search sessions across the org. Individual rows only for an org admin; other roles receive aggregates.',
  input: z.object({
    ...sessionFilterFields,
    cursor: cursorInput,
    limit: limitInput(50),
    query: z.string().min(1).max(200).optional(),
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
  access: 'viewer',
  audit: { action: 'VIEW_TRANSCRIPT' },
  description:
    "Search other users' transcripts (org admin only). Audited per distinct session returned; limited to 200 calls per user per day.",
  input: z.object({ limit: limitInput(20, 10), query: z.string().min(1).max(200) }),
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
  input: z.object({ include: sessionIncludeInput, session_id: uuidInput }),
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
  input: z.object({ session_ids: z.array(uuidInput).min(2).max(4) }),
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
  input: z.object({
    cursor: cursorInput,
    justification: z.string().min(10).max(1000).optional(),
    max_bytes: maxBytesInput,
    session_id: uuidInput,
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
