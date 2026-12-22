// `admin_*` tools (design 4.2). Role `admin` (ORG_ADMIN). Every write is confirm-gated and
// audited in the write transaction.
//
// Tier depends on the arguments or the target for several tools (`scopesFor`/`tierFor`).
// Where the answer needs a database fact (is this rule a security control?), the pipeline
// resolves it into `ToolFacts` first; an absent fact is treated as the dangerous answer so
// a pipeline that forgets to resolve it fails closed to tier 2.

import { z } from 'zod';

import { AGENT_TYPES } from '../../agent-registry';
import { CONFIGURABLE_JOBS } from '../../jobs';
import { MODEL_TIERS } from '../../model-policy';
import { TOOL_CATEGORIES } from '../../tool-category';
import { read, write } from '../builders';
import {
  confirmFields,
  cursorInput,
  limitInput,
  numericIdInput,
  Panel,
  slugInput,
  TargetResult,
  uuidOf,
  writeResult,
} from '../common';
import type { Scope, Tier } from '../scopes';
import type { ToolFacts } from '../tool-def';
import { idString, isoDateTime, labelString } from '../untrusted';

const AgentTypeEnum = z.enum(AGENT_TYPES).describe('The coding agent.');
const PRIVILEGE: readonly Scope[] = ['admin:privilege'];
const NONE: readonly Scope[] = [];

/**
 * Jobs that read transcripts with a paid model, control retention, evaluate and deliver
 * alerts, or post the weekly digest to every channel (design 4.2; review F2: switching
 * `evaluate-alerts` off silences every security rule). Mirrors `SENSITIVE_JOBS` in
 * packages/actions/src/jobs.ts.
 */
export const SENSITIVE_JOBS = [
  'judge-sessions',
  'sweep-retention',
  'evaluate-alerts',
  'send-report-digest',
] as const;

export function isSensitiveJob(job: string): boolean {
  return (SENSITIVE_JOBS as readonly string[]).includes(job);
}

/** Fail closed: only an explicit `false` fact makes a rule non-security. */
function ruleIsSecurity(facts: ToolFacts | undefined): boolean {
  return facts?.securityRule !== false;
}

function tierOf(extra: readonly Scope[]): Tier {
  return extra.length > 0 ? 2 : 1;
}

// ── admin read ───────────────────────────────────────────────────────────────

export const ADMIN_SETTINGS_SECTIONS = [
  'grants',
  'adapters',
  'alerts',
  'jobs',
  'model_policy',
  'price_tables',
  'org_roles',
  'team_roles',
  'retention',
] as const;

export const adminGetSettings = read({
  access: 'admin',
  description:
    'Admin page data for one section. Alert channel targets are masked (host only). Price tables are fetched server-side from ingest.',
  input: z.strictObject({
    agent_type: AgentTypeEnum.optional(),
    cursor: cursorInput,
    limit: limitInput(100),
    section: z.enum(ADMIN_SETTINGS_SECTIONS).describe('Which admin page to read.'),
  }),
  name: 'admin_get_settings',
  output: z.object({
    next_cursor: idString().nullable(),
    panel: Panel,
    section: z.enum(ADMIN_SETTINGS_SECTIONS),
  }),
  scopes: ['admin:read'],
  title: 'Get admin settings',
});

// ── admin write: alerts ──────────────────────────────────────────────────────

const ruleId = uuidOf('Alert rule id, from the alerts section of admin_get_settings');
const channelId = uuidOf('Alert channel id, from the alerts section of admin_get_settings');

export const adminSetAlertRuleEnabled = write({
  access: 'admin',
  auditAction: 'ALERT_RULE_CHANGED',
  description:
    'Enable or disable an alert rule. Security-control rules (such as secret exposure) need step-up approval.',
  idempotent: true,
  input: z.strictObject({
    ...confirmFields,
    enabled: z.boolean().describe('The new state.'),
    rule_id: ruleId,
  }),
  name: 'admin_set_alert_rule_enabled',
  output: writeResult(TargetResult),
  scopes: ['admin:write'],
  scopesFor: (_i, facts) => (ruleIsSecurity(facts) ? PRIVILEGE : NONE),
  tier: 1,
  tierFor: (_i, facts) => tierOf(ruleIsSecurity(facts) ? PRIVILEGE : NONE),
  title: 'Enable or disable an alert rule',
});

export const adminUpdateBudgetThreshold = write({
  access: 'admin',
  auditAction: 'ALERT_RULE_CHANGED',
  description:
    'Set the budget and window of a budget_threshold rule. Raising the budget or shortening the window (loosening detection) needs step-up approval.',
  idempotent: true,
  input: z.strictObject({
    ...confirmFields,
    params: z
      .strictObject({
        budgetUsd: z.number().positive().max(1e9).describe('Budget in US dollars.'),
        windowDays: z
          .number()
          .int()
          .min(1)
          .max(365)
          .optional()
          .describe('Window the budget covers, in days.'),
      })
      .describe('The new threshold.'),
    rule_id: ruleId,
  }),
  name: 'admin_update_budget_threshold',
  output: writeResult(TargetResult),
  scopes: ['admin:write'],
  scopesFor: (_i, facts) =>
    ruleIsSecurity(facts) || facts?.raisesThreshold !== false ? PRIVILEGE : NONE,
  tier: 1,
  tierFor: (_i, facts) =>
    tierOf(ruleIsSecurity(facts) || facts?.raisesThreshold !== false ? PRIVILEGE : NONE),
  title: 'Update a budget threshold',
});

export const adminAcknowledgeAlert = write({
  access: 'admin',
  auditAction: 'ALERT_ACKNOWLEDGED',
  description:
    'Acknowledge a fired alert event. Acknowledging an event of a security-control rule needs step-up approval.',
  idempotent: true,
  input: z.strictObject({
    ...confirmFields,
    event_id: numericIdInput.describe('Id of the fired alert (a number, not a UUID).'),
  }),
  name: 'admin_acknowledge_alert',
  output: writeResult(TargetResult),
  scopes: ['admin:write'],
  scopesFor: (_i, facts) => (ruleIsSecurity(facts) ? PRIVILEGE : NONE),
  tier: 1,
  tierFor: (_i, facts) => tierOf(ruleIsSecurity(facts) ? PRIVILEGE : NONE),
  title: 'Acknowledge an alert',
});

export const adminSilenceAlertRule = write({
  access: 'admin',
  auditAction: 'ALERT_SILENCED',
  description:
    'Silence an alert rule for 1, 4, 24 or 72 hours. Silencing a security-control rule needs step-up approval.',
  idempotent: true,
  input: z.strictObject({
    ...confirmFields,
    hours: z.literal([1, 4, 24, 72]).describe('How long the silence lasts.'),
    rule_id: ruleId,
  }),
  name: 'admin_silence_alert_rule',
  output: writeResult(TargetResult),
  scopes: ['admin:write'],
  scopesFor: (_i, facts) => (ruleIsSecurity(facts) ? PRIVILEGE : NONE),
  tier: 1,
  tierFor: (_i, facts) => tierOf(ruleIsSecurity(facts) ? PRIVILEGE : NONE),
  title: 'Silence an alert rule',
});

export const adminUnsilenceAlertRule = write({
  access: 'admin',
  auditAction: 'ALERT_RULE_CHANGED',
  description: 'Remove the silence from an alert rule (restores protection).',
  idempotent: true,
  input: z.strictObject({ ...confirmFields, rule_id: ruleId }),
  name: 'admin_unsilence_alert_rule',
  output: writeResult(TargetResult),
  scopes: ['admin:write'],
  tier: 1,
  title: 'Unsilence an alert rule',
});

/** The arguments each `kind` takes. All of them are required, and no other kind's. */
const MODEL_POLICY_FIELDS = {
  allowed_models: ['models'],
  cheap_categories: ['categories'],
  tier_override: ['model', 'tier'],
} as const;
const MODEL_POLICY_KINDS = ['tier_override', 'allowed_models', 'cheap_categories'] as const;

export const adminSetModelPolicy = write({
  access: 'admin',
  auditAction: 'MODEL_POLICY_CHANGED',
  description:
    'Set model policy for an agent. kind says which part: tier_override takes model and tier, allowed_models takes models, cheap_categories takes categories. Send only the arguments of that kind.',
  idempotent: true,
  // One plain object, not a union per kind: model APIs refuse a tool whose input schema has
  // oneOf, anyOf or allOf at the root. The pairing is checked below instead.
  input: z
    .strictObject({
      ...confirmFields,
      agent_type: AgentTypeEnum,
      categories: z
        .array(z.enum(TOOL_CATEGORIES))
        .max(50)
        .optional()
        .describe(
          'Only with kind cheap_categories, and required there: the complete new list. Categories left out are removed; an empty list returns to the default.',
        ),
      kind: z
        .enum(MODEL_POLICY_KINDS, {
          error: 'must be tier_override, allowed_models or cheap_categories',
        })
        .describe(
          'tier_override sets or clears the tier of one model; allowed_models replaces the allowed-model list; cheap_categories replaces the cheap tool categories.',
        ),
      model: z
        .string()
        .min(1)
        .max(200)
        .optional()
        .describe('Only with kind tier_override, and required there: the model id.'),
      models: z
        .array(z.string().min(1).max(200))
        .max(200)
        .optional()
        .describe(
          'Only with kind allowed_models, and required there: the complete new list of model ids, at most 100. Models left out are removed; an empty list allows every model.',
        ),
      tier: z
        .enum(MODEL_TIERS)
        .nullable()
        .optional()
        .describe(
          'Only with kind tier_override, and required there: the new tier. null removes the override.',
        ),
    })
    .superRefine((v, ctx) => {
      const wanted: readonly string[] = MODEL_POLICY_FIELDS[v.kind];
      for (const field of ['model', 'tier', 'models', 'categories'] as const) {
        const message = wanted.includes(field)
          ? v[field] === undefined && `is required with kind ${v.kind}`
          : v[field] !== undefined &&
            `not used with kind ${v.kind}, which takes ${wanted.join(' and ')}`;
        if (message) {
          ctx.addIssue({ code: 'custom', message, path: [field] });
        }
      }
    }),
  name: 'admin_set_model_policy',
  output: writeResult(z.object({ agent_type: AgentTypeEnum })),
  scopes: ['admin:write'],
  tier: 1,
  title: 'Set model policy',
});

// ── admin write: jobs ────────────────────────────────────────────────────────

const jobName = z.enum(CONFIGURABLE_JOBS).describe('The job.');

export const adminUpdateJobConfig = write({
  access: 'admin',
  auditAction: 'ADMIN_JOB_CONFIG_CHANGED',
  description:
    'Enable, disable or reschedule a configurable job. judge-sessions, sweep-retention, evaluate-alerts and send-report-digest need step-up approval.',
  idempotent: true,
  input: z.strictObject({
    ...confirmFields,
    enabled: z.boolean().optional().describe('Omit to leave it as it is.'),
    job: jobName,
    run_hour_utc: z
      .number()
      .int()
      .min(0)
      .max(23)
      .optional()
      .describe('Hour of the daily run, UTC.'),
    run_minute_utc: z
      .number()
      .int()
      .min(0)
      .max(59)
      .optional()
      .describe('Minute of the daily run, UTC.'),
  }),
  name: 'admin_update_job_config',
  output: writeResult(z.object({ job: labelString() })),
  scopes: ['admin:write'],
  scopesFor: (i) => (isSensitiveJob(i.job) ? PRIVILEGE : NONE),
  tier: 1,
  tierFor: (i) => tierOf(isSensitiveJob(i.job) ? PRIVILEGE : NONE),
  title: 'Update a job schedule',
});

export const adminTriggerJob = write({
  access: 'admin',
  auditAction: 'ADMIN_JOB_TRIGGERED',
  description:
    'Request a one-off run of a scheduled job. Maintenance jobs are run from the dashboard. sweep-retention permanently deletes transcripts, judge-sessions sends transcripts to a paid model, evaluate-alerts and send-report-digest send messages to the alert channels: those four need step-up approval.',
  idempotent: false,
  input: z.strictObject({ ...confirmFields, job: jobName }),
  name: 'admin_trigger_job',
  output: writeResult(z.object({ job: labelString(), run_requested_at: isoDateTime() })),
  scopes: ['admin:write'],
  scopesFor: (i) => (isSensitiveJob(i.job) ? PRIVILEGE : NONE),
  tier: 1,
  tierFor: (i) => tierOf(isSensitiveJob(i.job) ? PRIVILEGE : NONE),
  title: 'Trigger a job',
});

// ── admin write: alert channels (outbound data sinks) ────────────────────────

export const adminAddAlertChannel = write({
  access: 'admin',
  auditAction: 'ALERT_CHANNEL_CHANGED',
  description:
    'Add an alert destination (Slack webhook on hooks.slack.com, or email). Generic webhooks are not available over MCP.',
  idempotent: false,
  input: z.strictObject({
    ...confirmFields,
    target: z.string().min(3).max(2048).describe('The Slack webhook URL, or the email address.'),
    type: z.enum(['slack_webhook', 'email']).describe('What target is.'),
  }),
  name: 'admin_add_alert_channel',
  output: writeResult(TargetResult),
  scopes: ['admin:privilege'],
  tier: 2,
  title: 'Add an alert channel',
});

export const adminSetAlertChannelEnabled = write({
  access: 'admin',
  auditAction: 'ALERT_CHANNEL_CHANGED',
  description:
    'Enable or disable an alert channel. Both need step-up approval (disabling channels switches alert delivery off); enabling re-validates the stored target.',
  idempotent: true,
  input: z.strictObject({
    ...confirmFields,
    channel_id: channelId,
    enabled: z.boolean().describe('The new state.'),
  }),
  name: 'admin_set_alert_channel_enabled',
  output: writeResult(TargetResult),
  scopes: ['admin:privilege'],
  tier: 2,
  title: 'Enable or disable an alert channel',
});

export const adminDeleteAlertChannel = write({
  access: 'admin',
  auditAction: 'ALERT_CHANNEL_CHANGED',
  description: 'Delete an alert channel.',
  destructive: true,
  idempotent: true,
  input: z.strictObject({ ...confirmFields, channel_id: channelId }),
  name: 'admin_delete_alert_channel',
  output: writeResult(TargetResult),
  scopes: ['admin:privilege'],
  tier: 2,
  title: 'Delete an alert channel',
});

// ── admin write: roles, grants, retention ────────────────────────────────────

export const adminSetOrgRole = write({
  access: 'admin',
  auditAction: 'ROLE_GRANT',
  description:
    'Set a user org role to MEMBER, VIEWER_AGGREGATE or INVESTIGATOR. Refused for your own role, for a current ORG_ADMIN, and when it would leave no org admin.',
  idempotent: true,
  input: z.strictObject({
    ...confirmFields,
    role: z.enum(['MEMBER', 'VIEWER_AGGREGATE', 'INVESTIGATOR']).describe('The new org role.'),
    user_id: uuidOf('User id, from the org_roles or team_roles section of admin_get_settings'),
  }),
  name: 'admin_set_org_role',
  output: writeResult(TargetResult),
  scopes: ['admin:privilege'],
  tier: 2,
  title: 'Set an org role',
});

export const adminSetTeamRole = write({
  access: 'admin',
  auditAction: 'ROLE_GRANT',
  description: 'Set a user team role to MEMBER or LEAD. Refused for your own user.',
  idempotent: true,
  input: z.strictObject({
    ...confirmFields,
    role: z.enum(['MEMBER', 'LEAD']).describe('The new team role.'),
    team: slugInput,
    user_id: uuidOf('User id, from the org_roles or team_roles section of admin_get_settings'),
  }),
  name: 'admin_set_team_role',
  output: writeResult(TargetResult),
  scopes: ['admin:privilege'],
  tier: 2,
  title: 'Set a team role',
});

export const adminApproveGrants = write({
  access: 'admin',
  auditAction: 'GRANT_APPROVED',
  description:
    'Approve pending access grants by explicit id for 1 to 720 hours. Refuses any grant requested by you. There is no approve-all.',
  idempotent: true,
  input: z.strictObject({
    ...confirmFields,
    grant_ids: z
      .array(uuidOf('Grant id'))
      .min(1)
      .max(20)
      .describe('Pending grants, from the grants section of admin_get_settings.'),
    hours: z.number().int().min(1).max(720).describe('How long the access lasts once approved.'),
  }),
  name: 'admin_approve_grants',
  output: writeResult(
    z.object({
      approved: z.array(idString()),
      skipped: z.array(z.object({ id: idString(), reason: labelString() })),
    }),
  ),
  scopes: ['admin:privilege'],
  tier: 2,
  title: 'Approve access grants',
});

export const adminRevokeGrant = write({
  access: 'admin',
  auditAction: 'GRANT_REVOKED',
  description: 'Revoke an access grant.',
  destructive: true,
  idempotent: true,
  input: z.strictObject({
    ...confirmFields,
    grant_id: uuidOf('Grant id, from the grants section of admin_get_settings'),
  }),
  name: 'admin_revoke_grant',
  output: writeResult(TargetResult),
  scopes: ['admin:privilege'],
  tier: 2,
  title: 'Revoke an access grant',
});

export const adminSetTeamRetention = write({
  access: 'admin',
  auditAction: 'RETENTION_OVERRIDE_CHANGED',
  description:
    'Set a team transcript retention override in days (minimum 30), or null to use the default. Shortening deletes transcripts on the next sweep.',
  destructive: true,
  idempotent: true,
  input: z.strictObject({
    ...confirmFields,
    retention_days: z
      .number()
      .int()
      .min(30)
      .max(3650)
      .nullable()
      .describe('Days to keep transcripts. null returns to the default.'),
    team: slugInput,
  }),
  name: 'admin_set_team_retention',
  output: writeResult(z.object({ retention_days: z.number().int().nullable() })),
  scopes: ['admin:privilege'],
  tier: 2,
  title: 'Set team retention',
});

export const ADMIN_TOOLS = [
  adminGetSettings,
  adminSetAlertRuleEnabled,
  adminUpdateBudgetThreshold,
  adminAcknowledgeAlert,
  adminSilenceAlertRule,
  adminUnsilenceAlertRule,
  adminSetModelPolicy,
  adminUpdateJobConfig,
  adminTriggerJob,
  adminAddAlertChannel,
  adminSetAlertChannelEnabled,
  adminDeleteAlertChannel,
  adminSetOrgRole,
  adminSetTeamRole,
  adminApproveGrants,
  adminRevokeGrant,
  adminSetTeamRetention,
] as const;
