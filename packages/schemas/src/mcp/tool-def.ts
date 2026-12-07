// MCP tool definition shape (design section 4.5): pure metadata plus zod. Handlers live
// in apps/mcp; nothing here imports a runtime.

import type { z } from 'zod';

import type { Scope, Tier } from './scopes';

/**
 * Role predicate a tool needs, evaluated against the LIVE role at call time.
 *
 *   any          active user
 *   owner        the session/token/share belongs to the caller
 *   lead         active LEAD/MAINTAINER of the team, or ORG_ADMIN (admin bypass reported as a path)
 *   lead_strict  active LEAD/MAINTAINER only; no ORG_ADMIN bypass
 *   viewer       ORG_ADMIN, VIEWER_AGGREGATE, INVESTIGATOR
 *   requester    ORG_ADMIN, INVESTIGATOR
 *   admin        ORG_ADMIN
 *   org_session  ORG_ADMIN, or an active access grant (resolveOrgSessionAccess)
 */
export const ACCESS_RULE_IDS = [
  'any',
  'owner',
  'lead',
  'lead_strict',
  'viewer',
  'requester',
  'admin',
  'org_session',
] as const;
export type AccessRuleId = (typeof ACCESS_RULE_IDS)[number];

/**
 * `AuditAction` values MCP tools may write. Mirrors the Prisma enum in packages/db
 * (schemas cannot import db), including the values added by the mcp_oauth migration
 * (section 2.1). The M01 parity test in packages/db is the guard against drift.
 */
export const MCP_AUDIT_ACTIONS = [
  'VIEW_SESSION',
  'VIEW_TRANSCRIPT',
  'EXPORT_TEAM',
  'DELETE_REQUEST',
  'HOOK_TOKEN_REVOKED',
  'ROLE_GRANT',
  'RETENTION_OVERRIDE_CHANGED',
  'GRANT_REQUESTED',
  'GRANT_APPROVED',
  'GRANT_REVOKED',
  'ALERT_ACKNOWLEDGED',
  'ALERT_SILENCED',
  'MODEL_POLICY_CHANGED',
  'ADMIN_JOB_TRIGGERED',
  'ADMIN_JOB_CONFIG_CHANGED',
  'PRIVACY_POLICY_CHANGED',
  'ALERT_RULE_CHANGED',
  'ALERT_CHANNEL_CHANGED',
  'GRANT_DENIED',
  'MCP_STEPUP_DENIED',
  'PROFILE_UPDATED',
] as const;
export type McpAuditAction = (typeof MCP_AUDIT_ACTIONS)[number];

/**
 * Audit mode. `before_read` = row written and awaited BEFORE any data returns (fail-closed,
 * `audit_unavailable`); `in_tx` = written in the same transaction as the change; `none` =
 * no audit (parity with web, or not a privileged read).
 */
export type AuditMode = 'none' | 'before_read' | 'in_tx';

export type RateClass = 'cheap' | 'expensive' | 'transcript' | 'write';

/** Result caps (section 4.1). */
export const MAX_RESULT_BYTES = 100 * 1024;
export const MAX_TRANSCRIPT_PAGE_BYTES = 64 * 1024;

/**
 * Facts the pipeline resolves from the database BEFORE scope evaluation, for tools whose
 * scope or tier depends on the target and not just the arguments (e.g. whether an alert
 * rule is a security control). An absent fact is treated as the dangerous answer, so a
 * pipeline that forgets to resolve it fails closed (tier 2).
 */
export type ToolFacts = {
  /** The target alert rule's type is in SECURITY_RULE_TYPES. */
  securityRule?: boolean;
  /** The change raises a budget threshold (loosens detection). */
  raisesThreshold?: boolean;
};

export type ToolAnnotations = {
  readOnlyHint: boolean;
  destructiveHint: boolean;
  idempotentHint: boolean;
  openWorldHint: false;
};

export type ToolMeta<I extends z.ZodType = z.ZodType, O extends z.ZodType = z.ZodType> = {
  name: string;
  title: string;
  description: string;
  input: I;
  /** Every string here is untrusted()/enum/id/date/label/numeric (schema-walk test). */
  output: O;
  /** ALL of these are required. */
  scopes: readonly Scope[];
  /** Argument- or fact-dependent EXTRA scopes, unioned with `scopes`. */
  scopesFor?(input: z.infer<I>, facts?: ToolFacts): readonly Scope[];
  /** Extra scopes when the access decision's path is `admin_bypass` (the "ind" team tools). */
  adminBypassScopes?: readonly Scope[];
  access: AccessRuleId;
  kind: 'read' | 'write';
  /** Static tier. A tier-2 tool must require at least one tier-2 scope. */
  tier: Tier;
  tierFor?(input: z.infer<I>, facts?: ToolFacts): Tier;
  annotations: ToolAnnotations;
  audit: AuditMode;
  /** The AuditAction written; null only when `audit` is 'none'. */
  auditAction: McpAuditAction | null;
  /**
   * Required when a WRITE tool has `auditAction: null`: why web parity has no audit row yet
   * (design section 10, F22). Absent otherwise.
   */
  auditDeferred?: string;
  limits: { rate: RateClass; maxBytes: number };
};

/** Heterogeneous collections of tools. */
export type AnyToolMeta = ToolMeta<z.ZodType, z.ZodType>;

/** Identity helper that keeps the input/output generics inferred at the definition site. */
export function defineToolMeta<I extends z.ZodType, O extends z.ZodType>(
  meta: ToolMeta<I, O>,
): ToolMeta<I, O> {
  return meta;
}

/** Resolve a tool's full scope requirement for one call. `adminBypass` adds `adminBypassScopes`. */
export function requiredScopes<I extends z.ZodType, O extends z.ZodType>(
  tool: ToolMeta<I, O>,
  input: z.infer<I>,
  opts: { facts?: ToolFacts; adminBypass?: boolean } = {},
): Scope[] {
  const all = new Set<Scope>(tool.scopes);
  for (const s of tool.scopesFor?.(input, opts.facts) ?? []) {
    all.add(s);
  }
  if (opts.adminBypass) {
    for (const s of tool.adminBypassScopes ?? []) {
      all.add(s);
    }
  }
  return [...all];
}

/** Resolve a tool's tier for one call: the higher of the static tier and `tierFor`. */
export function resolveTier<I extends z.ZodType, O extends z.ZodType>(
  tool: ToolMeta<I, O>,
  input: z.infer<I>,
  facts?: ToolFacts,
): Tier {
  const dynamic = tool.tierFor?.(input, facts) ?? 1;
  return tool.tier === 2 || dynamic === 2 ? 2 : 1;
}

/**
 * Scopes that must be held for the preview step of a tool, without an input. The static
 * `scopes` only; used for `tools/list` filtering and the 401 `scope=` hint.
 */
export function staticScopes(tool: AnyToolMeta): readonly Scope[] {
  return tool.scopes;
}

/** True when the scope set held by a token satisfies `needed`. */
export function holdsScopes(held: ReadonlySet<Scope>, needed: readonly Scope[]): boolean {
  return needed.every((s) => held.has(s));
}

/** The scopes in `needed` the token lacks (for the `insufficient_scope` challenge). */
export function missingScopes(held: ReadonlySet<Scope>, needed: readonly Scope[]): Scope[] {
  return needed.filter((s) => !held.has(s));
}

/** Tool-level error codes (section 4.5). `insufficient_scope` is the HTTP 403 challenge, not a tool error. */
export const MCP_TOOL_ERROR_CODES = [
  'invalid_input',
  'not_found',
  'forbidden',
  'confirmation_required',
  'approval_required',
  'declined',
  'rate_limited',
  'audit_unavailable',
  'conflict',
  'internal',
] as const;
export type McpToolErrorCode = (typeof MCP_TOOL_ERROR_CODES)[number];
