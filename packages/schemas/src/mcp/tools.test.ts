import { describe, expect, it } from 'vitest';
import { z } from 'zod';

import { AGENT_REGISTRY } from '../agent-registry';
import { CAPABILITY_MANIFEST, manifestToolNames } from './capability-manifest';
import { isStepUpScope, maxScopeTier, SCOPES } from './scopes';
import { ACCESS_RULE_IDS, MAX_RESULT_BYTES, requiredScopes, resolveTier } from './tool-def';
import { isSensitiveJob, SENSITIVE_JOBS } from './tools/admin';
import { ALL_TOOLS, getToolMeta, TOOL_BY_NAME } from './tools/index';
import { findUnmarkedStrings } from './untrusted';

// The design tables (docs/mcp/DESIGN.md 4.2) transcribed as an explicit expectation:
//   name -> `access | static scopes | static tier | audit action or -`
// A new tool, or a changed scope/role/tier/audit, fails here until a reviewer edits this table.
const EXPECTED: Record<string, string> = {
  admin_acknowledge_alert: 'admin|admin:write|1|ALERT_ACKNOWLEDGED',
  admin_add_alert_channel: 'admin|admin:privilege|2|ALERT_CHANNEL_CHANGED',
  admin_approve_grants: 'admin|admin:privilege|2|GRANT_APPROVED',
  admin_delete_alert_channel: 'admin|admin:privilege|2|ALERT_CHANNEL_CHANGED',
  admin_get_settings: 'admin|admin:read|1|-',
  admin_revoke_grant: 'admin|admin:privilege|2|GRANT_REVOKED',
  admin_set_alert_channel_enabled: 'admin|admin:privilege|2|ALERT_CHANNEL_CHANGED',
  admin_set_alert_rule_enabled: 'admin|admin:write|1|ALERT_RULE_CHANGED',
  admin_set_model_policy: 'admin|admin:write|1|MODEL_POLICY_CHANGED',
  admin_set_org_role: 'admin|admin:privilege|2|ROLE_GRANT',
  admin_set_team_retention: 'admin|admin:privilege|2|RETENTION_OVERRIDE_CHANGED',
  admin_set_team_role: 'admin|admin:privilege|2|ROLE_GRANT',
  admin_silence_alert_rule: 'admin|admin:write|1|ALERT_SILENCED',
  admin_trigger_job: 'admin|admin:write|1|ADMIN_JOB_TRIGGERED',
  admin_unsilence_alert_rule: 'admin|admin:write|1|ALERT_RULE_CHANGED',
  admin_update_budget_threshold: 'admin|admin:write|1|ALERT_RULE_CHANGED',
  admin_update_job_config: 'admin|admin:write|1|ADMIN_JOB_CONFIG_CHANGED',
  grants_list_mine: 'requester|grants:request|1|-',
  grants_request: 'requester|grants:request|1|GRANT_REQUESTED',
  me_get_audit_log: 'any|me:read|1|-',
  me_get_insights: 'any|me:read|1|-',
  me_get_privacy_settings: 'any|me:read|1|-',
  me_get_profile: 'any|me:read|1|-',
  me_get_pull_request: 'any|me:read|1|-',
  me_get_report: 'any|me:read|1|-',
  me_get_session: 'owner|me:read|1|-',
  me_get_session_transcript: 'owner|me:read|1|-',
  me_get_trends: 'any|me:read|1|-',
  me_get_usage_summary: 'any|me:read|1|-',
  me_link_session_pull_request: 'owner|me:write|1|-',
  me_list_cli_tokens: 'any|me:read|1|-',
  me_list_pull_requests: 'any|me:read|1|-',
  me_list_sessions: 'any|me:read|1|-',
  me_request_account_deletion: 'any|me:destructive|2|DELETE_REQUEST',
  me_revoke_cli_token: 'owner|me:destructive|2|HOOK_TOKEN_REVOKED',
  me_revoke_session_share: 'owner|me:privacy|2|GRANT_REVOKED',
  me_search_transcripts: 'any|me:read|1|-',
  me_share_session: 'owner|me:privacy|2|GRANT_APPROVED',
  me_submit_session_feedback: 'owner|me:write|1|-',
  me_unlink_session_pull_request: 'owner|me:write|1|-',
  me_update_privacy_settings: 'any|me:privacy|2|PRIVACY_POLICY_CHANGED',
  me_update_profile: 'any|me:write|1|PROFILE_UPDATED',
  org_compare_sessions: 'org_session|org:sessions|2|VIEW_SESSION',
  org_get_metrics: 'viewer|org:read|1|-',
  org_get_overview: 'viewer|org:read|1|-',
  org_get_report: 'viewer|org:read|1|-',
  org_get_session: 'org_session|org:sessions|2|VIEW_SESSION',
  org_get_session_transcript: 'org_session|org:sessions|2|VIEW_TRANSCRIPT',
  org_list_teams: 'viewer|org:read|1|-',
  org_search_sessions: 'viewer|org:read|1|-',
  org_search_transcripts: 'admin|org:read,org:sessions|2|VIEW_TRANSCRIPT',
  org_simulate_model_routing: 'viewer|org:read|1|-',
  team_get_member: 'lead|team:read|1|VIEW_SESSION',
  team_get_member_session_transcript: 'lead_strict|team:transcripts|2|VIEW_TRANSCRIPT',
  team_get_metrics: 'lead|team:read|1|-',
  team_get_overview: 'lead|team:read|1|-',
  team_get_report: 'lead|team:read|1|-',
  team_get_roster: 'lead|team:read|1|EXPORT_TEAM',
  team_get_session: 'lead|team:read|1|VIEW_SESSION',
  team_get_trends: 'lead|team:read|1|-',
  team_list: 'lead|team:read|1|-',
  team_list_active_sessions: 'lead|team:read|1|VIEW_SESSION',
  team_list_sessions: 'lead|team:read|1|-',
};

const RULE_ID = '00000000-0000-4000-8000-000000000001';

// Writes that have no audit row today because web has none either (design section 10, F22).
const DEFERRED_AUDIT = [
  'me_link_session_pull_request',
  'me_submit_session_feedback',
  'me_unlink_session_pull_request',
];

const IND_TEAM_TOOLS = [
  'team_get_member',
  'team_get_roster',
  'team_get_session',
  'team_list_active_sessions',
  'team_list_sessions',
];

type JsonSchema = {
  additionalProperties?: unknown;
  anyOf?: JsonSchema[];
  oneOf?: JsonSchema[];
  properties?: Record<string, JsonSchema>;
  required?: string[];
  type?: string;
  maxLength?: number;
  format?: string;
  enum?: unknown[];
  const?: unknown;
  items?: JsonSchema;
};

function inputJson(schema: z.ZodType): JsonSchema {
  return z.toJSONSchema(schema, { io: 'input', unrepresentable: 'any' }) as JsonSchema;
}

function branches(json: JsonSchema): JsonSchema[] {
  return json.oneOf ?? json.anyOf ?? [json];
}

describe('tool catalogue', () => {
  it('registers exactly the tools in the design (the expectation table is the review gate)', () => {
    expect(ALL_TOOLS.map((t) => t.name).sort()).toEqual(Object.keys(EXPECTED).sort());
    expect(ALL_TOOLS.length).toBe(63);
    expect(new Set(ALL_TOOLS.map((t) => t.name)).size).toBe(ALL_TOOLS.length);
    expect(TOOL_BY_NAME.size).toBe(ALL_TOOLS.length);
    expect(getToolMeta('me_get_profile')?.name).toBe('me_get_profile');
  });

  it.each(ALL_TOOLS.map((t) => [t.name, t] as const))(
    '%s: access, scope, tier, audit match the design',
    (name, tool) => {
      const got = [
        tool.access,
        [...tool.scopes].sort().join(','),
        tool.tier,
        tool.auditAction ?? '-',
      ].join('|');
      expect(got).toBe(EXPECTED[name]);
    },
  );

  it.each(ALL_TOOLS.map((t) => [t.name, t] as const))('%s: is well formed', (name, tool) => {
    expect(name).toMatch(/^(me|team|org|grants|admin)_[a-z]+(_[a-z]+)*$/);
    expect(tool.title.length).toBeGreaterThan(3);
    expect(tool.description.length).toBeGreaterThan(20);
    expect(tool.scopes.length).toBeGreaterThan(0);
    for (const s of tool.scopes) {
      expect(SCOPES).toContain(s);
    }
    expect(ACCESS_RULE_IDS).toContain(tool.access);
    // No tool without scope/role/tier: the static tier is the max tier of the static scopes,
    // so a tier-2 tool always requires a tier-2 scope and never hides behind a tier-1 one.
    expect(tool.tier).toBe(maxScopeTier(tool.scopes));
    if (tool.tier === 2) {
      expect(tool.scopes.some(isStepUpScope)).toBe(true);
    }
    expect(tool.annotations.openWorldHint).toBe(false);
    expect(tool.limits.maxBytes).toBeLessThanOrEqual(MAX_RESULT_BYTES);
    // Both schemas must convert to JSON Schema (MCP inputSchema/outputSchema).
    expect(() => z.toJSONSchema(tool.input, { io: 'input', unrepresentable: 'any' })).not.toThrow();
    expect(() =>
      z.toJSONSchema(tool.output, { io: 'output', unrepresentable: 'any' }),
    ).not.toThrow();
  });

  it('read tools are read-only, audited-before-read only with an action, and take no confirm', () => {
    for (const tool of ALL_TOOLS.filter((t) => t.kind === 'read')) {
      expect(tool.annotations.readOnlyHint).toBe(true);
      expect(tool.annotations.destructiveHint).toBe(false);
      expect(tool.audit === 'before_read').toBe(tool.auditAction !== null);
      expect(tool.audit).not.toBe('in_tx');
      for (const b of branches(inputJson(tool.input))) {
        expect(Object.keys(b.properties ?? {})).not.toContain('confirm');
      }
    }
  });

  it('write tools require `confirm` (no default), are not read-only and are audited or explicitly deferred', () => {
    const writes = ALL_TOOLS.filter((t) => t.kind === 'write');
    expect(writes.length).toBe(9 + 1 + 16);
    const deferred: string[] = [];
    for (const tool of writes) {
      expect(tool.annotations.readOnlyHint).toBe(false);
      expect(tool.limits.rate).toBe('write');
      for (const b of branches(inputJson(tool.input))) {
        expect(b.required ?? []).toContain('confirm');
        expect(b.properties?.confirm?.type).toBe('boolean');
        expect(Object.keys(b.properties ?? {})).toContain('confirm_token');
      }
      // Every write returns the preview/applied envelope.
      const out = z.toJSONSchema(tool.output, {
        io: 'output',
        unrepresentable: 'any',
      }) as JsonSchema;
      const statuses = branches(out).map((o) => o.properties?.status?.const);
      expect(statuses.sort()).toEqual(['applied', 'preview']);
      if (tool.auditAction === null) {
        deferred.push(tool.name);
        expect(tool.auditDeferred?.length ?? 0).toBeGreaterThan(10);
        expect(tool.audit).toBe('none');
      } else {
        expect(tool.audit).toBe('in_tx');
        expect(tool.auditDeferred).toBeUndefined();
      }
    }
    expect(deferred.sort()).toEqual(DEFERRED_AUDIT);
  });

  it('flags destructive tools per the design', () => {
    const destructive = ALL_TOOLS.filter((t) => t.annotations.destructiveHint)
      .map((t) => t.name)
      .sort();
    expect(destructive).toEqual(
      [
        'admin_delete_alert_channel',
        'admin_revoke_grant',
        'admin_set_team_retention',
        'me_request_account_deletion',
        'me_revoke_cli_token',
        'me_revoke_session_share',
        'me_unlink_session_pull_request',
      ].sort(),
    );
    for (const t of ALL_TOOLS) {
      if (t.annotations.destructiveHint) {
        expect(t.kind).toBe('write');
      }
    }
  });

  it('is agent-neutral: no agent name appears in a tool name, title or description', () => {
    const words = new Set<string>();
    for (const [key, def] of Object.entries(AGENT_REGISTRY)) {
      words.add(key.toLowerCase().replace(/_/g, ' '));
      words.add(def.label.toLowerCase());
    }
    for (const tool of ALL_TOOLS) {
      const haystack =
        `${tool.name.replace(/_/g, ' ')} ${tool.title} ${tool.description}`.toLowerCase();
      for (const word of words) {
        expect(haystack, `${tool.name} mentions "${word}"`).not.toMatch(
          new RegExp(`(^|[^a-z])${word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}($|[^a-z])`),
        );
      }
    }
  });

  it('excludes hook-token minting, email change and approve-all', () => {
    const names = ALL_TOOLS.map((t) => t.name);
    expect(names).not.toContain('me_update_email');
    expect(
      names.filter((n) => /mint|issue|hook_token|email|approve_all|password|login/.test(n)),
    ).toEqual([]);
    expect(names).toContain('me_list_cli_tokens');
    expect(names).toContain('me_revoke_cli_token');
    // The web capabilities for those are present in the manifest as exclusions.
    expect(CAPABILITY_MANIFEST['virtual:me-email-change']).toHaveProperty('excluded');
    expect(CAPABILITY_MANIFEST['virtual:hook-token-mint']).toHaveProperty('excluded');
    expect(CAPABILITY_MANIFEST['route:api/auth/token/route.ts#POST']).toHaveProperty('excluded');
    expect(
      CAPABILITY_MANIFEST['action:admin/access-grants/actions.ts#approveAllPending'],
    ).toHaveProperty('excluded');
  });

  it('never lets "me" scoping or visibility come from arguments', () => {
    for (const tool of ALL_TOOLS) {
      const props = branches(inputJson(tool.input)).flatMap((b) => Object.keys(b.properties ?? {}));
      if (tool.name.startsWith('me_')) {
        expect(props, tool.name).not.toContain('user_id');
        expect(props, tool.name).not.toContain('login');
        expect(props, tool.name).not.toContain('team');
      }
      expect(props, tool.name).not.toContain('visible_ids');
      expect(props, tool.name).not.toContain('visibleIds');
      expect(props, tool.name).not.toContain('url');
    }
  });

  it('refuses arguments it does not know, at every level of every input', () => {
    // A dropped argument is a wrong answer: a misspelled filter would return unfiltered data.
    const open: string[] = [];
    const walk = (node: JsonSchema | undefined, at: string): void => {
      if (!node) {
        return;
      }
      if (node.properties || node.type === 'object') {
        if (node.additionalProperties !== false) {
          open.push(at);
        }
      }
      for (const [k, v] of Object.entries(node.properties ?? {})) {
        walk(v, `${at}.${k}`);
      }
      for (const b of [...(node.anyOf ?? []), ...(node.oneOf ?? [])]) {
        walk(b, at);
      }
      walk(node.items, `${at}[]`);
    };
    for (const tool of ALL_TOOLS) {
      walk(inputJson(tool.input), tool.name);
    }
    expect(open).toEqual([]);
  });

  it('bounds every input string and array', () => {
    const walk = (node: JsonSchema | undefined, at: string): void => {
      if (!node) {
        return;
      }
      if (node.type === 'string' && node.enum === undefined && node.const === undefined) {
        expect(node.maxLength, `${at} has no maxLength`).toBeGreaterThan(0);
      }
      for (const [k, v] of Object.entries(node.properties ?? {})) {
        walk(v, `${at}.${k}`);
      }
      for (const b of [...(node.anyOf ?? []), ...(node.oneOf ?? [])]) {
        walk(b, at);
      }
      walk(node.items, `${at}[]`);
    };
    for (const tool of ALL_TOOLS) {
      walk(inputJson(tool.input), tool.name);
    }
  });

  it('output schemas are default-deny: every string is untrusted(), an id, date, label, numeric or url', () => {
    for (const tool of ALL_TOOLS) {
      expect(findUnmarkedStrings(tool.output), `${tool.name} output has a bare z.string()`).toEqual(
        [],
      );
    }
  });

  it('only the five "ind" team tools take the admin-bypass scope, and it is tier 2', () => {
    const withBypass = ALL_TOOLS.filter((t) => (t.adminBypassScopes?.length ?? 0) > 0)
      .map((t) => t.name)
      .sort();
    expect(withBypass).toEqual(IND_TEAM_TOOLS);
    for (const name of withBypass) {
      const tool = getToolMeta(name);
      expect(tool?.adminBypassScopes).toEqual(['org:sessions']);
      expect(tool?.access).toBe('lead');
    }
    const sample = z.object({}).parse({});
    const roster = getToolMeta('team_get_roster');
    expect(roster && requiredScopes(roster, sample)).toEqual(['team:read']);
    expect(roster && requiredScopes(roster, sample, { adminBypass: true }).sort()).toEqual([
      'org:sessions',
      'team:read',
    ]);
    // The strict transcript tool has no bypass at all.
    expect(getToolMeta('team_get_member_session_transcript')?.access).toBe('lead_strict');
  });
});

// scopesFor/tierFor branches: [tool, input, facts, expected tier, expected scopes (sorted)]
type Branch = [
  string,
  Record<string, unknown>,
  Record<string, boolean> | undefined,
  1 | 2,
  string[],
];
const confirm = { confirm: false };
const BRANCHES: Branch[] = [
  [
    'admin_set_alert_rule_enabled',
    { ...confirm, enabled: false, rule_id: RULE_ID },
    { securityRule: false },
    1,
    ['admin:write'],
  ],
  [
    'admin_set_alert_rule_enabled',
    { ...confirm, enabled: false, rule_id: RULE_ID },
    { securityRule: true },
    2,
    ['admin:privilege', 'admin:write'],
  ],
  // Fail closed: a pipeline that did not resolve the fact gets tier 2.
  [
    'admin_set_alert_rule_enabled',
    { ...confirm, enabled: false, rule_id: RULE_ID },
    undefined,
    2,
    ['admin:privilege', 'admin:write'],
  ],
  [
    'admin_silence_alert_rule',
    { ...confirm, hours: 1, rule_id: RULE_ID },
    { securityRule: false },
    1,
    ['admin:write'],
  ],
  [
    'admin_silence_alert_rule',
    { ...confirm, hours: 72, rule_id: RULE_ID },
    { securityRule: true },
    2,
    ['admin:privilege', 'admin:write'],
  ],
  [
    'admin_update_budget_threshold',
    { ...confirm, params: { budgetUsd: 10 }, rule_id: RULE_ID },
    { raisesThreshold: false, securityRule: false },
    1,
    ['admin:write'],
  ],
  [
    'admin_update_budget_threshold',
    { ...confirm, params: { budgetUsd: 10 }, rule_id: RULE_ID },
    { raisesThreshold: true, securityRule: false },
    2,
    ['admin:privilege', 'admin:write'],
  ],
  [
    'admin_update_budget_threshold',
    { ...confirm, params: { budgetUsd: 10 }, rule_id: RULE_ID },
    { raisesThreshold: false, securityRule: true },
    2,
    ['admin:privilege', 'admin:write'],
  ],
  [
    'admin_update_budget_threshold',
    { ...confirm, params: { budgetUsd: 10 }, rule_id: RULE_ID },
    undefined,
    2,
    ['admin:privilege', 'admin:write'],
  ],
  [
    'admin_update_job_config',
    { ...confirm, job: 'index-transcripts' },
    undefined,
    1,
    ['admin:write'],
  ],
  [
    'admin_update_job_config',
    { ...confirm, job: 'judge-sessions' },
    undefined,
    2,
    ['admin:privilege', 'admin:write'],
  ],
  [
    'admin_update_job_config',
    { ...confirm, job: 'sweep-retention' },
    undefined,
    2,
    ['admin:privilege', 'admin:write'],
  ],
  [
    'admin_trigger_job',
    { ...confirm, job: 'evaluate-alerts' },
    undefined,
    2,
    ['admin:privilege', 'admin:write'],
  ],
  [
    'admin_trigger_job',
    { ...confirm, job: 'judge-sessions' },
    undefined,
    2,
    ['admin:privilege', 'admin:write'],
  ],
  // evaluate-alerts is the only evaluator of security rules (review F2): tier 2 for any change.
  [
    'admin_update_job_config',
    { ...confirm, job: 'evaluate-alerts' },
    undefined,
    2,
    ['admin:privilege', 'admin:write'],
  ],
  [
    'admin_acknowledge_alert',
    { ...confirm, event_id: '7' },
    { securityRule: false },
    1,
    ['admin:write'],
  ],
  [
    'admin_acknowledge_alert',
    { ...confirm, event_id: '7' },
    { securityRule: true },
    2,
    ['admin:privilege', 'admin:write'],
  ],
  // Fail closed: an event whose rule type was not resolved is treated as a security one.
  [
    'admin_acknowledge_alert',
    { ...confirm, event_id: '7' },
    undefined,
    2,
    ['admin:privilege', 'admin:write'],
  ],
];

describe('scopesFor / tierFor', () => {
  it.each(BRANCHES)('%s %j facts=%j -> tier %i', (name, input, facts, tier, scopes) => {
    const tool = getToolMeta(name);
    expect(tool).toBeDefined();
    if (!tool) {
      return;
    }
    const parsed = tool.input.parse(input);
    expect(resolveTier(tool, parsed, facts)).toBe(tier);
    expect(requiredScopes(tool, parsed, facts ? { facts } : {}).sort()).toEqual(scopes);
  });

  it('every tool with a tierFor or scopesFor is covered by a branch above and escalates consistently', () => {
    const dynamic = ALL_TOOLS.filter((t) => t.tierFor || t.scopesFor)
      .map((t) => t.name)
      .sort();
    expect(dynamic).toEqual([...new Set(BRANCHES.map((b) => b[0]))].sort());
    for (const [name, input, facts, tier] of BRANCHES) {
      const tool = getToolMeta(name);
      if (!tool) {
        continue;
      }
      const parsed = tool.input.parse(input);
      const scopes = requiredScopes(tool, parsed, facts ? { facts } : {});
      // tierFor says 2 exactly when a tier-2 scope is required: tier-2 never hides behind tier 1.
      expect(scopes.some(isStepUpScope)).toBe(tier === 2);
      expect(tool.tierFor === undefined || tool.scopesFor !== undefined).toBe(true);
    }
  });

  it('classifies the sensitive jobs', () => {
    expect([...SENSITIVE_JOBS].sort()).toEqual([
      'evaluate-alerts',
      'judge-sessions',
      'send-report-digest',
      'sweep-retention',
    ]);
    expect(isSensitiveJob('evaluate-alerts')).toBe(true);
    expect(isSensitiveJob('judge-sessions')).toBe(true);
    expect(isSensitiveJob('sync-teams')).toBe(false);
  });
});

describe('capability manifest vs tools', () => {
  it('only references tools that exist, and every tool is reachable from some capability', () => {
    const referenced = manifestToolNames();
    for (const name of referenced) {
      expect(TOOL_BY_NAME.has(name), `manifest names unknown tool ${name}`).toBe(true);
    }
    for (const tool of ALL_TOOLS) {
      expect(referenced.has(tool.name), `${tool.name} is not in the manifest`).toBe(true);
    }
  });
});

describe('tool inputs explain themselves', () => {
  type Described = JsonSchema & { description?: string; additionalProperties?: unknown };

  it.each(ALL_TOOLS.map((t) => [t.name, t] as const))(
    '%s: every input property has a description',
    (_name, tool) => {
      const missing = branches(inputJson(tool.input)).flatMap((b) =>
        Object.entries((b.properties ?? {}) as Record<string, Described>)
          .filter(([, p]) => !p.description)
          .map(([k]) => k),
      );
      expect(missing).toEqual([]);
    },
  );

  it('an id must have the format of its column', () => {
    const session = getToolMeta('me_get_session')?.input as z.ZodType;
    expect(session.safeParse({ session_id: 'nope' }).success).toBe(false);
    expect(session.safeParse({ session_id: '00000000-0000-0000-0000-0000000000AB' }).success).toBe(
      true,
    );
    const ack = getToolMeta('admin_acknowledge_alert')?.input as z.ZodType;
    expect(ack.safeParse({ confirm: false, event_id: '42' }).success).toBe(true);
    expect(ack.safeParse({ confirm: false, event_id: '9'.repeat(19) }).success).toBe(false);
  });

  it('org_search_sessions refuses a filter it cannot apply instead of dropping it', () => {
    const search = getToolMeta('org_search_sessions')?.input as z.ZodType;
    expect(search.safeParse({ agent_type: 'CODEX', query: 'PROJ-1' }).success).toBe(true);
    expect(search.safeParse({ status: 'CRASHED' }).success).toBe(false);
    expect(search.safeParse({ mode: 'plan' }).success).toBe(false);
  });

  it('admin_add_alert_channel does not advertise a name it would discard', () => {
    const add = inputJson(getToolMeta('admin_add_alert_channel')?.input as z.ZodType);
    expect(Object.keys(add.properties ?? {})).not.toContain('name');
  });
});
