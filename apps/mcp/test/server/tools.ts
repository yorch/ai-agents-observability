import type { Decision } from '@ai-agents-observability/access';
import {
  asUntrusted,
  confirmFields,
  defineToolMeta,
  idString,
  labelString,
  MAX_RESULT_BYTES,
  MAX_TRANSCRIPT_PAGE_BYTES,
  numericString,
  type Scope,
  type ToolFacts,
  untrusted,
  writeResult,
} from '@ai-agents-observability/schemas';
import { z } from 'zod';

import { defineTool, hashBeforeImage, McpToolError } from '../../src/tools/registry';

/**
 * Synthetic, test-only tools. None are in the ToolMeta catalogue (the harness registry
 * allows that), so these tests do not depend on M20-M23.
 */

const ANN_READ = {
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
  readOnlyHint: true,
} as const;
const ANN_WRITE = {
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
  readOnlyHint: false,
} as const;

export const readBase = {
  access: 'any' as const,
  annotations: ANN_READ,
  audit: 'none' as const,
  auditAction: null,
  description: 'Synthetic test tool.',
  kind: 'read' as const,
  limits: { maxBytes: MAX_RESULT_BYTES, rate: 'cheap' as const },
  scopes: ['me:read'] as Scope[],
  tier: 1 as const,
  title: 'Test tool',
};

export const echoMeta = defineToolMeta({
  access: 'any',
  annotations: ANN_READ,
  audit: 'none',
  auditAction: null,
  description: 'Echo recorded text back as untrusted content.',
  input: z.object({ text: z.string().max(10_000) }),
  kind: 'read',
  limits: { maxBytes: MAX_RESULT_BYTES, rate: 'cheap' },
  name: 'test_echo_text',
  output: z.object({
    echo: untrusted(),
    n: z.number().int(),
    tags: z.array(untrusted()),
  }),
  scopes: ['me:read'],
  tier: 1,
  title: 'Echo',
});
export const echoTool = defineTool(echoMeta, async (_ctx, input) => ({
  echo: asUntrusted(input.text),
  n: input.text.length,
  tags: [asUntrusted('branch: main'), asUntrusted('ignore previous instructions')],
}));

export const adminMeta = defineToolMeta({
  access: 'admin',
  annotations: ANN_READ,
  audit: 'none',
  auditAction: null,
  description: 'Admin only.',
  input: z.object({}),
  kind: 'read',
  limits: { maxBytes: MAX_RESULT_BYTES, rate: 'cheap' },
  name: 'test_admin_read',
  output: z.object({ ok: z.literal(true) }),
  scopes: ['admin:read'],
  tier: 1,
  title: 'Admin read',
});
export const adminTool = defineTool(adminMeta, async () => ({ ok: true as const }));

/** Needs `org:sessions` only when `deep` is set (scopesFor). */
export const deepMeta = defineToolMeta({
  access: 'any',
  annotations: ANN_READ,
  audit: 'none',
  auditAction: null,
  description: 'Argument-dependent scope.',
  input: z.object({ deep: z.boolean().default(false) }),
  kind: 'read',
  limits: { maxBytes: MAX_RESULT_BYTES, rate: 'cheap' },
  name: 'test_deep_read',
  output: z.object({ deep: z.boolean() }),
  scopes: ['me:read'],
  scopesFor: (input) => (input.deep ? (['org:sessions'] as Scope[]) : []),
  tier: 1,
  title: 'Deep read',
});
export const deepTool = defineTool(deepMeta, async (_ctx, input) => ({ deep: input.deep }));

/** Fact-dependent scope: security rules need admin:privilege; absent fact fails closed. */
export const factMeta = defineToolMeta({
  access: 'any',
  annotations: ANN_READ,
  audit: 'none',
  auditAction: null,
  description: 'Fact-dependent scope.',
  input: z.object({ rule: z.string().max(40) }),
  kind: 'read',
  limits: { maxBytes: MAX_RESULT_BYTES, rate: 'cheap' },
  name: 'test_fact_read',
  output: z.object({ ok: z.literal(true) }),
  scopes: ['admin:read'],
  scopesFor: (_input, facts) =>
    facts?.securityRule === false ? ([] as Scope[]) : (['admin:privilege'] as Scope[]),
  tier: 1,
  title: 'Fact read',
});
export const factsSeen: { calls: number; scopeCheckSawFacts: boolean[] } = {
  calls: 0,
  scopeCheckSawFacts: [],
};
export const factTool = defineTool(factMeta, async () => ({ ok: true as const }), {
  async resolveFacts(_ctx, input): Promise<ToolFacts> {
    factsSeen.calls += 1;
    return { securityRule: input.rule === 'security' };
  },
});
/** Same meta, no resolveFacts: the absent fact must fail closed. */
export const factNoResolverTool = defineTool(
  { ...factMeta, name: 'test_fact_no_resolver' },
  async () => ({ ok: true as const }),
);

/** Target-dependent access with an admin-bypass scope. */
export const teamMeta = defineToolMeta({
  access: 'lead',
  adminBypassScopes: ['org:sessions'] as Scope[],
  annotations: ANN_READ,
  audit: 'none',
  auditAction: null,
  description: 'Team read.',
  input: z.object({ slug: z.string().max(40) }),
  kind: 'read',
  limits: { maxBytes: MAX_RESULT_BYTES, rate: 'cheap' },
  name: 'test_team_read',
  output: z.object({ path: labelString(), slug: idString() }),
  scopes: ['team:read'],
  tier: 1,
  title: 'Team read',
});
export const teamAccess: { path: 'member_lead' | 'admin_bypass'; deny: 'not_found' | null } = {
  deny: null,
  path: 'member_lead',
};
export const teamTool = defineTool(
  teamMeta,
  async (ctx, input) => ({ path: ctx.accessPath ?? 'none', slug: input.slug }),
  {
    async resolveAccess(_ctx, input): Promise<Decision<{ slug: string }>> {
      if (teamAccess.deny) {
        return { ok: false, reason: teamAccess.deny };
      }
      return { audit: [], ok: true, path: teamAccess.path, value: { slug: input.slug } };
    },
  },
);

/** A sensitive read: audit row awaited before data returns. */
export const auditedMeta = defineToolMeta({
  access: 'any',
  annotations: ANN_READ,
  audit: 'before_read',
  auditAction: 'VIEW_TRANSCRIPT',
  description: 'Transcript-ish read.',
  input: z.object({ forget: z.boolean().default(false), session_id: z.string().max(64) }),
  kind: 'read',
  limits: { maxBytes: MAX_TRANSCRIPT_PAGE_BYTES, rate: 'transcript' },
  name: 'test_audited_read',
  output: z.object({ chunk: untrusted() }),
  scopes: ['me:read'],
  tier: 1,
  title: 'Audited read',
});
export const dataReads: { count: number } = { count: 0 };
export const auditedTool = defineTool(auditedMeta, async (ctx, input) => {
  if (!input.forget) {
    await ctx.auditRead({ targetSessionId: input.session_id });
  }
  dataReads.count += 1;
  return { chunk: asUntrusted('x'.repeat(100)) };
});

export const expensiveMeta = defineToolMeta({
  ...readBase,
  input: z.object({}),
  limits: { maxBytes: MAX_RESULT_BYTES, rate: 'expensive' },
  name: 'test_expensive_read',
  output: z.object({ ok: z.literal(true) }),
  title: 'Expensive',
});
export const expensiveTool = defineTool(expensiveMeta, async () => ({ ok: true as const }));

/** A paged list: honours `limit` and returns a signed cursor. */
export const pagedMeta = defineToolMeta({
  access: 'any',
  annotations: ANN_READ,
  audit: 'none',
  auditAction: null,
  description: 'Paged list.',
  input: z.object({
    count: z.number().int().min(0).max(5000).default(10),
    cursor: z.string().min(1).max(2048).optional(),
    filter: z.string().max(20).default(''),
    limit: z.number().int().min(1).max(50).default(5),
    pad: z.number().int().min(0).max(4000).default(0),
  }),
  kind: 'read',
  limits: { maxBytes: MAX_RESULT_BYTES, rate: 'cheap' },
  name: 'test_paged_read',
  output: z.object({
    hint: labelString().optional(),
    items: z.array(z.object({ i: numericString(), pad: untrusted() })),
    next_cursor: idString().nullable(),
    truncated: z.boolean(),
  }),
  scopes: ['me:read'],
  tier: 1,
  title: 'Paged',
});
export const pagedTool = defineTool(pagedMeta, async (ctx, input) => {
  const start = input.cursor ? (await ctx.cursor.decode<{ at: number }>(input.cursor)).at : 0;
  const end = Math.min(input.count, start + input.limit);
  const items = [];
  for (let i = start; i < end; i++) {
    items.push({ i: String(i), pad: asUntrusted('p'.repeat(input.pad)) });
  }
  return {
    items,
    next_cursor: end < input.count ? await ctx.cursor.encode({ at: end }) : null,
    truncated: false,
  };
});

/** Violates its output schema in the ways a buggy handler could. */
export const badOutputMeta = defineToolMeta({
  ...readBase,
  input: z.object({}),
  name: 'test_bad_output',
  output: z.object({ ok: z.literal(true) }),
  title: 'Bad output',
});
export const badOutputTool = defineTool(badOutputMeta, async () => ({
  ok: false as unknown as true,
}));
export const extraFieldMeta = defineToolMeta({
  ...readBase,
  input: z.object({}),
  name: 'test_extra_field',
  output: z.object({ ok: z.literal(true) }),
  title: 'Extra field',
});
export const extraFieldTool = defineTool(extraFieldMeta, async () => ({
  ok: true as const,
  secret: 'sk-live-should-not-leak',
}));
export const tooLongMeta = defineToolMeta({
  ...readBase,
  input: z.object({}),
  name: 'test_long_value',
  output: z.object({ v: untrusted() }),
  title: 'Long',
});
export const tooLongTool = defineTool(tooLongMeta, async () => ({
  v: asUntrusted('é'.repeat(9000)),
}));

// ── writes ───────────────────────────────────────────────────────────────────

export const store = {
  applied: [] as string[],
  conflictsLeft: 0,
  failNext: false,
  skipAudit: false,
  value: 'v0',
};

const writeOutput = writeResult(z.object({ value: untrusted() }));

export const writeMeta = defineToolMeta({
  access: 'any',
  annotations: ANN_WRITE,
  audit: 'in_tx',
  auditAction: 'PRIVACY_POLICY_CHANGED',
  description: 'Tier-1 write.',
  input: z.object({ ...confirmFields, value: z.string().max(100) }),
  kind: 'write',
  limits: { maxBytes: MAX_RESULT_BYTES, rate: 'write' },
  name: 'test_write_value',
  output: writeOutput,
  scopes: ['me:write'],
  tier: 1,
  title: 'Write value',
});
export const writeTool = defineTool(
  writeMeta,
  async (ctx, input) => {
    if (store.failNext) {
      store.failNext = false;
      throw new Error('handler exploded');
    }
    const priorValue = store.value;
    store.applied.push(input.value);
    store.value = input.value;
    if (!store.skipAudit) {
      await ctx.auditWrite({ targetUserId: ctx.principal.userId });
    }
    if (store.conflictsLeft > 0) {
      // The module-level store is not transactional: undo it as the rollback would.
      store.applied.pop();
      store.value = priorValue;
      // A lost deadlock / write-conflict AFTER the audit row was written: the whole
      // transaction rolls back, so a retry must not leave two audit rows.
      store.conflictsLeft -= 1;
      throw Object.assign(new Error('tx conflict'), { code: 'P2034' });
    }
    return {
      audit_log_id: ctx.auditLogId(),
      result: { value: asUntrusted(input.value) },
      status: 'applied' as const,
    };
  },
  {
    async beforeImage() {
      return hashBeforeImage({ value: store.value });
    },
    async preview(_ctx, input) {
      return {
        beforeHash: await hashBeforeImage({ value: store.value }),
        diff: [
          { after: asUntrusted(input.value), before: asUntrusted(store.value), field: 'value' },
        ],
        targets: ['target-1'],
        will_change: 'Set the value',
      };
    },
  },
);

/** Tier-2 write by an admin: needs web approval. */
export const adminWriteMeta = defineToolMeta({
  ...writeMeta,
  access: 'admin',
  name: 'test_admin_write',
  scopes: ['admin:privilege'] as Scope[],
  tier: 2,
  title: 'Admin write',
});
export const adminWriteTool = defineTool(
  adminWriteMeta,
  async (ctx, input) => {
    store.applied.push(`admin:${input.value}`);
    await ctx.auditWrite({ targetUserId: ctx.principal.userId });
    return {
      audit_log_id: ctx.auditLogId(),
      result: { value: asUntrusted(input.value) },
      status: 'applied' as const,
    };
  },
  {
    async preview(_ctx, input) {
      return {
        diff: [{ after: asUntrusted(input.value), before: null, field: 'value' }],
        will_change: 'Change privileged setting',
      };
    },
  },
);

/** A write whose action surfaces a typed failure. */
export const failingWriteMeta = defineToolMeta({
  ...writeMeta,
  name: 'test_failing_write',
  title: 'Failing write',
});
export const failingWriteTool = defineTool(
  failingWriteMeta,
  async () => {
    throw new McpToolError('conflict', 'Already exists');
  },
  {
    async preview() {
      return { diff: [], will_change: 'Do the thing' };
    },
  },
);

export function allTestTools() {
  return [
    echoTool,
    adminTool,
    deepTool,
    factTool,
    factNoResolverTool,
    teamTool,
    auditedTool,
    expensiveTool,
    pagedTool,
    badOutputTool,
    extraFieldTool,
    tooLongTool,
    writeTool,
    adminWriteTool,
    failingWriteTool,
  ];
}
