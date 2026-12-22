// Shared input and output fragments for the MCP tool catalogue (design section 4.1).
//
// INPUT strings may be bare `z.string()`; OUTPUT strings must come from `untrusted.ts`.

import { z } from 'zod';

import { AGENT_TYPES } from '../agent-registry';
import { UUID_RE } from '../uuid';
import {
  idString,
  isoDateTime,
  labelString,
  numericString,
  untrusted,
  untrustedOrNull,
  urlString,
} from './untrusted';

// ── Enums reused across tools ────────────────────────────────────────────────

export const AgentTypeInput = z.enum(AGENT_TYPES).describe('Only this coding agent.');
export const RANGES = ['7d', '30d', '90d'] as const;
export const RangeSchema = z.enum(RANGES).describe('Trailing window that ends now.');
export const REPORT_FORMATS = ['json', 'md', 'csv'] as const; // `bundle` is excluded (4.4)
export const ReportFormatSchema = z
  .enum(REPORT_FORMATS)
  .describe('json returns panels; md and csv return one rendered text.');
export const SESSION_STATUSES = [
  'ACTIVE',
  'COMPLETED',
  'CRASHED',
  'TIMED_OUT',
  'ABANDONED',
] as const;
export const SESSION_SHAPES = [
  'exploratory',
  'focused-edit',
  'debugging',
  'planning',
  'multi-tool',
  'minimal',
] as const;
export const FRICTION_BANDS = ['low', 'medium', 'high'] as const;
export const ORG_ROLES = ['MEMBER', 'ORG_ADMIN', 'VIEWER_AGGREGATE', 'INVESTIGATOR'] as const;
export const TEAM_ROLES = ['MEMBER', 'LEAD', 'MAINTAINER'] as const;
export const GRANT_SCOPES = ['SINGLE_SESSION', 'USER_SESSIONS'] as const;
export const GRANT_STATUSES = ['pending', 'active', 'expired', 'revoked'] as const;
export const PR_STATES = ['OPEN', 'CLOSED', 'MERGED'] as const;
export const SESSION_INCLUDES = [
  'events',
  'models',
  'tools',
  'skills',
  'scores',
  'feedback',
  'prs',
  'shares',
  'visuals',
] as const;
export const SENTIMENTS = ['up', 'down'] as const;
export const RUBRIC_SHAPE_VALUES = [
  'exploratory',
  'focused-edit',
  'debugging',
  'planning',
  'other',
] as const;
export const RUBRIC_OUTCOME_VALUES = ['yes', 'partly', 'no'] as const;

// ── Input fragments ──────────────────────────────────────────────────────────

/** Opaque, HMAC-signed keyset cursor (bound to user + tool + args hash by the server). */
export const cursorInput = z
  .string()
  .min(1)
  .max(2048)
  .optional()
  .describe(
    'next_cursor from the previous page of the same call. Keep every other filter unchanged.',
  );

/** `limit` with a per-tool ceiling (50 for sessions/audit/events, 100 for flat lists). */
export function limitInput(max: 20 | 50 | 100, def: number = 25) {
  return z
    .number()
    .int()
    .min(1)
    .max(max)
    .default(Math.min(def, max))
    .describe(`Items to return, at most ${max}.`);
}

/**
 * An id of ours. The format is checked here because the value reaches a uuid column, where
 * Postgres rejects a malformed one with an error rather than "no such row". Any version and
 * variant is accepted (`z.uuid()` is stricter than the column).
 */
export function uuidOf(what: string) {
  return z.string().max(36).regex(UUID_RE, 'must be a UUID').describe(`${what} (a UUID).`);
}
export const sessionIdInput = uuidOf('Session id, as returned in session_id');
/** A bigint id in decimal. Bounded so it always fits int64. */
export const numericIdInput = z
  .string()
  .max(18)
  .regex(/^\d{1,18}$/, 'must be a whole number, sent as a string');
export const slugInput = z
  .string()
  .min(1)
  .max(100)
  .describe(
    'Team slug, as returned by team_list or org_list_teams, such as acme/platform (not the display name).',
  );
export const repoInput = z.string().min(1).max(200).describe('Repository as owner/name.');
export const isoDateInput = z.string().min(8).max(40);

/** Every write tool takes these (design 4.1 "Writes"): `confirm` has NO default. */
export const confirmFields = {
  confirm: z
    .boolean()
    .describe(
      'false previews the change and returns a confirm_token; nothing is written. true applies it.',
    ),
  confirm_token: z
    .string()
    .min(16)
    .max(256)
    .optional()
    .describe(
      'Required with confirm:true: the token from the preview of these same arguments. Single use.',
    ),
} as const;

export const maxBytesInput = z
  .number()
  .int()
  .min(1024)
  .max(65536)
  .default(65536)
  .describe('Largest page to return, in bytes.');

export const sessionIncludeInput = z
  .array(z.enum(SESSION_INCLUDES))
  .max(SESSION_INCLUDES.length)
  .optional()
  .describe('Extra sections to return with the summary.');

/** `kind` and `name` of a `skill_detail` view. */
export const skillKindInput = z
  .enum(['skill', 'slash'])
  .describe('For skill_detail: skill for an invoked skill, slash for a slash command.');
export const skillNameInput = z
  .string()
  .min(1)
  .max(200)
  .describe('For skill_detail: the name exactly as the skills view lists it.');

export const sessionFilterFields = {
  agent_type: AgentTypeInput.optional(),
  band: z.enum(FRICTION_BANDS).optional().describe('Friction band.'),
  from: isoDateInput.optional().describe('Started at or after this ISO 8601 date or time.'),
  mode: z
    .string()
    .min(1)
    .max(64)
    .optional()
    .describe('Permission mode the session ran in, for example default or plan.'),
  repo: repoInput.optional(),
  shape: z.enum(SESSION_SHAPES).optional().describe('Kind of work the session was scored as.'),
  status: z.enum(SESSION_STATUSES).optional().describe('Lifecycle status.'),
  to: isoDateInput.optional().describe('Started at or before this ISO 8601 date or time.'),
} as const;

// ── Output fragments ─────────────────────────────────────────────────────────

/**
 * A cell in a generic table panel. Strict (review F9, REVIEW-final m6): a string cell is
 * an ISO date (`isoDateTime`), or an identifier-shaped value (`idString`: uuid, bigint id,
 * enum member, `HH:MM`), or recorded text wrapped in `untrusted()`. There is no free-text
 * `labelString` any more: a plain string with a space, quote, newline or non-ASCII fails
 * the output parse instead of reaching the model unfenced. Handlers wrap anything else with
 * `asUntrusted` (`toCell` in tools/org/shared.ts does so for every query string).
 */
export const Cell = z.union([
  z.number(),
  z.boolean(),
  z.null(),
  isoDateTime(),
  idString(),
  untrusted(),
]);

export const PanelColumn = z.object({
  key: labelString(),
  label: labelString(),
  unit: z.enum(['count', 'usd', 'ratio', 'percent', 'ms', 'tokens', 'score', 'text', 'date']),
});

export const PanelSeries = z.object({
  name: labelString(),
  points: z.array(z.object({ x: labelString(), y: z.number().nullable() })),
});

/**
 * Generic analytics panel: rows are arrays aligned with `columns` (no free-form object
 * keys, so every string stays classifiable). Used by the insights, trends, metrics and
 * report tools whose payloads are tables or series.
 */
export const Panel = z.object({
  columns: z.array(PanelColumn),
  hint: labelString().optional(),
  rows: z.array(z.array(Cell)),
  series: z.array(PanelSeries).optional(),
  truncated: z.boolean(),
  view: labelString(),
});

/**
 * One panel plus the parts of the same result that are not in its table: the totals that go
 * with a breakdown, and any second list. A client that reads only the panel is unaffected.
 */
export const PanelWithExtras = Panel.extend({ extra_panels: z.array(Panel).optional() });

/** A paged list: `{items, next_cursor|null, truncated}` (design 4.1 "Pagination"). */
export function pageOf<T extends z.ZodType>(item: T) {
  return z.object({
    hint: labelString().optional(),
    items: z.array(item),
    next_cursor: idString().nullable(),
    truncated: z.boolean(),
  });
}

/** `login` is null for an account without a GitHub login; `user_id` always identifies it. */
export const PersonRef = z.object({
  display_name: untrustedOrNull(),
  login: untrustedOrNull(),
  user_id: idString(),
});

export const SessionSummary = z.object({
  agent_type: z.enum(AGENT_TYPES),
  branch: untrustedOrNull(),
  cost_usd: numericString(),
  ended_at: isoDateTime().nullable(),
  friction_score: z.number().nullable(),
  input_tokens: numericString(),
  output_tokens: numericString(),
  owner: PersonRef.optional(),
  repo: untrustedOrNull(),
  session_id: idString(),
  shape: z.enum(SESSION_SHAPES).nullable(),
  started_at: isoDateTime(),
  status: z.enum(SESSION_STATUSES),
  title: untrustedOrNull(),
  tool_calls: z.number().int(),
  turns: z.number().int(),
});

export const SessionEvent = z.object({
  cost_usd: numericString().nullable(),
  duration_ms: z.number().nullable(),
  event_id: idString(),
  event_type: labelString(),
  occurred_at: isoDateTime(),
  success: z.boolean().nullable(),
  tool_name: untrustedOrNull(),
});

export const SessionDetail = z.object({
  events: z.object({ items: z.array(SessionEvent), truncated: z.boolean() }).optional(),
  feedback: z
    .object({
      note: untrustedOrNull(),
      rubric_shape: z.enum(RUBRIC_SHAPE_VALUES).nullable(),
      sentiment: z.enum(SENTIMENTS).nullable(),
      task_outcome: z.enum(RUBRIC_OUTCOME_VALUES).nullable(),
    })
    .nullable()
    .optional(),
  models: z
    .array(
      z.object({
        calls: z.number().int(),
        input_tokens: numericString(),
        model: untrusted(),
        output_tokens: numericString(),
      }),
    )
    .optional(),
  prs: z
    .array(
      z.object({
        link_source: labelString(),
        number: z.number().int(),
        repo: untrusted(),
        state: z.enum(PR_STATES),
        title: untrustedOrNull(),
      }),
    )
    .optional(),
  scores: z.array(z.object({ name: labelString(), value: z.number().nullable() })).optional(),
  session: SessionSummary,
  shares: z
    .array(
      z.object({
        expires_at: isoDateTime().nullable(),
        grant_id: idString(),
        grantee_email: untrusted(),
        grantee_user_id: idString(),
      }),
    )
    .optional(),
  skills: z
    .array(
      z.object({
        calls: z.number().int(),
        kind: labelString(),
        name: untrusted(),
      }),
    )
    .optional(),
  tools: z
    .array(z.object({ calls: z.number().int(), errors: z.number().int(), name: untrusted() }))
    .optional(),
  visuals: z.array(Panel).optional(),
});

/** One page of a redacted transcript, parsed to turns. Text is untrusted and up to 64 KiB. */
export const TranscriptPage = z.object({
  bytes: z.number().int(),
  next_cursor: idString().nullable(),
  session_id: idString(),
  truncated: z.boolean(),
  turns: z.array(
    z.object({
      at: isoDateTime().nullable(),
      index: z.number().int(),
      role: z.enum(['user', 'assistant', 'tool', 'system']),
      text: untrusted(65536),
    }),
  ),
});

export const SearchExcerpt = z.object({
  excerpt: untrusted(),
  owner: PersonRef.optional(),
  score: z.number(),
  session_id: idString(),
  turn_index: z.number().int(),
});

export const PullRequestRollup = z.object({
  cost_usd: numericString().describe(
    'Cost of every linked session, by all contributors. Counted when the pull request merges; 0 until then.',
  ),
  merged_at: isoDateTime().nullable(),
  number: z.number().int(),
  repo: untrusted(),
  sessions: z
    .number()
    .int()
    .describe('Linked sessions, by all contributors. Counted at merge; 0 until then.'),
  state: z.enum(PR_STATES),
  title: untrustedOrNull(),
  url: untrustedOrNull(),
});

export const ReportOutput = z.object({
  format: z.enum(REPORT_FORMATS),
  json: z.array(Panel).optional(),
  range: RangeSchema,
  text: untrusted(102400).optional(),
});

export const GrantSummary = z.object({
  expires_at: isoDateTime().nullable(),
  grant_id: idString(),
  granted_at: isoDateTime().nullable(),
  grantee_user_id: idString(),
  justification: untrusted(),
  requested_at: isoDateTime(),
  revoked_at: isoDateTime().nullable(),
  scope: z.enum(GRANT_SCOPES),
  status: z.enum(GRANT_STATUSES),
  target_session_id: idString().nullable(),
  target_user_id: idString().nullable(),
});

// ── Write envelope ───────────────────────────────────────────────────────────

const DiffValue = z.union([z.number(), z.boolean(), z.null(), untrusted()]);

export const DiffEntry = z.object({
  after: DiffValue,
  before: DiffValue,
  field: labelString(),
});

/**
 * Result of a write tool: either a `preview` (confirm:false, creates the server-side
 * confirmation row) or `applied`. `will_change` is a FIXED server-rendered template;
 * user-controlled text appears only inside `diff` as untrusted values.
 */
export function writeResult<T extends z.ZodType>(result: T) {
  return z.discriminatedUnion('status', [
    z.object({
      approval_required: z.boolean(),
      approval_url: urlString().optional(),
      confirm_token: idString(),
      diff: z.array(DiffEntry),
      expires_in: z.number().int(),
      status: z.literal('preview'),
      tier: z.union([z.literal(1), z.literal(2)]),
      will_change: labelString(),
    }),
    z.object({
      audit_log_id: idString().nullable(),
      result,
      status: z.literal('applied'),
    }),
  ]);
}

/** Result for writes that return nothing beyond the target id. */
export const TargetResult = z.object({ target_id: idString() });
