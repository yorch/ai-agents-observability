import {
  type AuditIntent,
  AuditUnavailableError,
  auditInTx,
  canRequestGrants,
  type Decision,
  isOrgAdmin,
  isOrgViewer,
  type RequestMeta,
  writeAuditStrict,
} from '@ai-agents-observability/access';
import {
  type ActionCtx,
  type ActionPolicy,
  JOINED_TX,
  withTxRetry,
} from '@ai-agents-observability/actions';
import type { AuditAction, OrgRole, PrismaClient } from '@ai-agents-observability/db';
import {
  type AccessRuleId,
  holdsScopes,
  MAX_RESULT_BYTES,
  missingScopes,
  type RateClass,
  requiredScopes,
  resolveTier,
  type Scope,
  staticScopes,
  type Tier,
  type ToolFacts,
} from '@ai-agents-observability/schemas';

import { assertLiveInTx } from '../auth/live';
import type { McpPrincipal } from '../auth/verify';
import { argsHashOf, confirmableArgs, consumeInTx, issuePreview } from '../lib/confirm';
import type { McpLogger } from '../lib/logger';
import { safeError } from '../lib/logger';
import type { RateRule } from '../lib/rate-limit';
import type { ResolvedMcpDeps } from './deps';
import { INTERNAL_ERROR_TEXT, McpToolError } from './errors';
import { describeInputIssues } from './input-issues';
import { type FinalizedOutput, finalizeOutput } from './output';
import type { RegisteredTool, ToolAuditIntent, ToolCtx } from './types';

/**
 * The `defineTool` pipeline (docs/mcp/DESIGN.md 4.5). Two phases, because a scope
 * failure is an HTTP 403 and must be decided before any response byte is written:
 *
 *   prepareToolCall (HTTP layer, before the SDK transport sees the request)
 *     tool lookup -> per-user rate limit -> static scopes -> input parse
 *     -> facts -> scopesFor -> role predicate / access resolution
 *     -> admin-bypass scopes -> tier
 *
 *   executeCall (inside the SDK request handler, with the prepared state)
 *     role/rate failures -> class rate limit -> input errors
 *     -> reads:  audit-before-read -> handler -> output
 *     -> writes: preview (confirm:false)  |  tx{ live re-check, access re-check,
 *                consume confirmation, before-image, handler, audit } (confirm:true)
 */

export const WRITE_TX_OPTIONS = { maxWait: 5_000, timeout: 10_000 } as const;
const MINUTE_MS = 60_000;

export type PreparedCall = {
  tool: RegisteredTool;
  principal: McpPrincipal;
  sessionId: string;
  meta: RequestMeta;
  logger: McpLogger;
  /** Parsed input; undefined when `inputIssues` is set. */
  input: unknown;
  inputIssues: string[] | null;
  facts: ToolFacts | undefined;
  tier: Tier;
  /** The access decision resolved at prepare time (null for tools without `resolveAccess`). */
  decision: Extract<Decision<unknown>, { ok: true }> | null;
  /** A failure decided at prepare time, thrown by `executeCall` in pipeline order. */
  early: McpToolError | null;
  /** Role denial, thrown after the early errors. */
  denied: McpToolError | null;
};

export type PrepareResult =
  | { kind: 'unknown_tool' }
  | { kind: 'insufficient_scope'; held: ReadonlySet<Scope>; required: Scope[]; missing: Scope[] }
  | { kind: 'ready'; prepared: PreparedCall };

export type CallEnv = {
  deps: ResolvedMcpDeps;
  auditSeen: AuditDedupe;
};

/**
 * Bounded map of "already audited" keys (insertion-order eviction). An entry may expire
 * (`ttlMs`), which is how the hourly active-session poll audit is deduped.
 *
 * SINGLE-REPLICA ASSUMPTION (review F12): per process; a restart or an eviction under a key
 * flood only causes an EXTRA audit row, never a missing one, so this fails toward more
 * audit rows.
 */
export class AuditDedupe {
  private readonly keys = new Map<string, number>();
  constructor(private readonly max = 20_000) {}
  has(key: string, nowMs: number = Date.now()): boolean {
    const until = this.keys.get(key);
    if (until === undefined) {
      return false;
    }
    if (until <= nowMs) {
      this.keys.delete(key);
      return false;
    }
    return true;
  }
  add(key: string, ttlMs?: number, nowMs: number = Date.now()): void {
    this.keys.delete(key);
    this.keys.set(key, ttlMs === undefined ? Number.POSITIVE_INFINITY : nowMs + ttlMs);
    if (this.keys.size > this.max) {
      const oldest = this.keys.keys().next();
      if (!oldest.done) {
        this.keys.delete(oldest.value);
      }
    }
  }
}

/** A team-level `VIEW_SESSION` (the active-session poll) is audited once per token+team per hour. */
export const TEAM_POLL_AUDIT_TTL_MS = 60 * 60_000;

/**
 * Audit intents whose repeats are collapsed (design 4.2): a transcript page once per
 * (actor, token, tool, access path, session) for the token's life, and the team
 * active-session poll once per (actor, token, tool, access path, team[, member]) per hour.
 * Other intents are written every time.
 *
 * Review F1/F4: `/me/settings/audit` is the record of who looked at whom, so the key
 * carries EVERY target on the row (session, user, team) and the tool and access path; two
 * different people or sessions viewed on one token each get their own row. An intent that
 * carries a justification (the accountability record of a non-opted-in admin read) is
 * never collapsed.
 */
export function auditDedupeKey(
  row: {
    action: string;
    justification?: string | null | undefined;
    targetSessionId?: string | null | undefined;
    targetTeamId?: string | null | undefined;
    targetUserId?: string | null | undefined;
  },
  principal: { userId: string; channel: { jti: string } },
  via: { tool?: string | null | undefined; accessPath?: string | null | undefined } = {},
): { key: string; ttlMs?: number } | null {
  if (row.justification) {
    return null;
  }
  // The durable daily cap of org_search_transcripts counts distinct request ids in the audit
  // log, so EVERY call of that tool must leave a row, including a repeat of sessions already
  // seen on this token. Never collapse its rows.
  if (via.tool === 'org_search_transcripts') {
    return null;
  }
  const who = [
    principal.userId,
    principal.channel.jti,
    via.tool ?? '',
    via.accessPath ?? '',
    row.action,
    `s:${row.targetSessionId ?? ''}`,
    `u:${row.targetUserId ?? ''}`,
    `t:${row.targetTeamId ?? ''}`,
  ].join('|');
  if (row.action === 'VIEW_TRANSCRIPT' && row.targetSessionId) {
    return { key: who };
  }
  if (row.action === 'VIEW_SESSION' && row.targetTeamId && !row.targetSessionId) {
    return { key: who, ttlMs: TEAM_POLL_AUDIT_TTL_MS };
  }
  return null;
}

/** MCP's action policy: stricter than web's (design 3.2, 4.4). */
export function mcpActionPolicy(): ActionPolicy {
  return {
    allowedAlertSinks: ['email', 'slack_webhook'],
    allowOrgAdminPromotion: false,
    allowSelfApproval: false,
    allowSelfRoleChange: false,
    maxGrantHours: 720,
    minRetentionDays: 30,
    securityRuleChangesNeedTier2: true,
  };
}

const ORG_RULE_PREDICATES: Record<string, (role: OrgRole) => boolean> = {
  admin: isOrgAdmin,
  requester: canRequestGrants,
  viewer: isOrgViewer,
};

/** Org-level role predicate for the access rules that need no target; null otherwise. */
export function orgRolePredicate(rule: string): ((role: string) => boolean) | null {
  const p = ORG_RULE_PREDICATES[rule];
  return p ? (role) => p(role as OrgRole) : null;
}

// ── rate limits ──────────────────────────────────────────────────────────────

type Rules = Record<'calls' | 'expensive' | 'writes' | 'transcript', RateRule>;

export function rateRules(config: ResolvedMcpDeps['config']): Rules {
  return {
    calls: { limit: config.mcp_rate_tool_calls_per_min_user, windowMs: MINUTE_MS },
    expensive: { limit: config.mcp_rate_tool_expensive_per_min_user, windowMs: MINUTE_MS },
    transcript: {
      limit: config.mcp_rate_transcript_bytes_per_10min_user,
      windowMs: 10 * MINUTE_MS,
    },
    writes: { limit: config.mcp_rate_tool_writes_per_min_user, windowMs: MINUTE_MS },
  };
}

function limitedError(retryAfterS: number): McpToolError {
  return new McpToolError(
    'rate_limited',
    'Rate limit reached. Wait retry_after_s seconds, then call again.',
    {
      retry_after_s: retryAfterS,
    },
  );
}

// ── ctx construction ─────────────────────────────────────────────────────────

type AuditState = { audited: boolean; writes: number; lastId: string | null };

type CtxParts = {
  env: CallEnv;
  prepared: Pick<PreparedCall, 'tool' | 'principal' | 'sessionId' | 'meta' | 'logger'>;
  input: unknown;
  signal: AbortSignal;
  db: PrismaClient;
  inTx: boolean;
  access: unknown;
  accessPath: ToolCtx['accessPath'];
  audit: AuditState;
  /** Tier of the confirmation consumed for this apply call (writes only). */
  consumedTier?: 1 | 2 | null;
};

function newAuditState(): AuditState {
  return { audited: false, lastId: null, writes: 0 };
}

async function bindCursor(env: CallEnv, p: CtxParts) {
  const bind = {
    argsHash: await argsHashOf(stripPaging(p.input)),
    tool: p.prepared.tool.meta.name,
    userId: p.prepared.principal.userId,
  };
  return {
    decode: <T>(token: string) => env.deps.cursors.decode<T>(token, bind, env.deps.now()),
    encode: (payload: unknown) => env.deps.cursors.encode(payload, bind, env.deps.now()),
  };
}

/** A cursor is bound to the filters, not to the page size or the cursor itself. */
function stripPaging(input: unknown): unknown {
  const args = { ...confirmableArgs(input) };
  delete args.cursor;
  delete args.limit;
  return args;
}

async function makeCtx(p: CtxParts): Promise<ToolCtx> {
  const { env, prepared } = p;
  const { deps } = env;
  const tool = prepared.tool.meta;
  const principal = prepared.principal;
  const meta: RequestMeta = { ...prepared.meta, toolName: tool.name };

  const intentFor = (intent: ToolAuditIntent | undefined) => {
    const action = (intent?.action ?? tool.auditAction) as AuditAction | null;
    if (!action) {
      throw new McpToolError('internal', 'This tool has no audit action.');
    }
    return { ...intent, action, actorUserId: principal.userId };
  };

  const ctx: ToolCtx = {
    access: p.access,
    accessPath: p.accessPath,
    actionCtx(): ActionCtx {
      return {
        actor: { channel: principal.channel, userId: principal.userId },
        allRunsDb: ctx.allRunsDb,
        db: ctx.db,
        meta,
        now: deps.now,
        policy: mcpActionPolicy(),
      };
    },
    allRunsDb: p.inTx ? () => p.db : (reason) => deps.allRunsDb(reason),
    auditLogId: () => p.audit.lastId,
    async auditRead(intent) {
      const row = intentFor(intent);
      const dedupe = auditDedupeKey(row, principal, {
        accessPath: p.accessPath,
        tool: tool.name,
      });
      if (dedupe) {
        const nowMs = deps.now().getTime();
        if (env.auditSeen.has(dedupe.key, nowMs)) {
          p.audit.audited = true;
          return;
        }
        await writeStrict(deps.db, row, meta, principal);
        env.auditSeen.add(dedupe.key, dedupe.ttlMs, nowMs);
      } else {
        await writeStrict(deps.db, row, meta, principal);
      }
      p.audit.audited = true;
    },
    async auditWrite(intent) {
      if (!p.inTx) {
        throw new McpToolError('internal', 'auditWrite is only valid while applying a write.');
      }
      await auditInTx(p.db, intentFor(intent), meta, principal.channel);
    },
    consumedTier: p.consumedTier ?? null,
    cursor: await bindCursor(env, p),
    db: p.db,
    effectiveTools: () =>
      deps.registry
        .list()
        .filter((t) => {
          if (!holdsScopes(principal.channel.scopes, staticScopes(t.meta))) {
            return false;
          }
          const pred = orgRolePredicate(t.meta.access);
          return pred ? pred(principal.orgRole) : true;
        })
        .map((t) => t.meta.name),
    inTx: p.inTx,
    logger: prepared.logger,
    meta,
    now: deps.now,
    openTranscript: async (key) => {
      if (!deps.openTranscript) {
        throw new McpToolError('internal', 'Transcript storage is not configured.');
      }
      return deps.openTranscript(key);
    },
    principal,
    async reserveAuditRead(intent, guard) {
      const row = intentFor(intent);
      try {
        await deps.db.$transaction(async (tx) => {
          await guard(tx as PrismaClient);
          await auditInTx(tx as PrismaClient, row, meta, principal.channel);
        });
      } catch (err) {
        if (err instanceof McpToolError) {
          throw err;
        }
        throw new McpToolError(
          'audit_unavailable',
          'The audit log is unavailable, so no data was returned. Try again in a minute.',
        );
      }
      p.audit.audited = true;
    },
    retention: {
      defaultDays: deps.config.transcript_retention_days,
      maxDays: deps.config.org_max_retention_days,
    },
    sessionId: prepared.sessionId,
    signal: p.signal,
    tool: tool.name,
  };
  return ctx;
}

async function writeStrict(
  db: PrismaClient,
  row: AuditIntent,
  meta: RequestMeta,
  principal: McpPrincipal,
): Promise<void> {
  try {
    await writeAuditStrict(db, row, meta, principal.channel);
  } catch (err) {
    if (err instanceof AuditUnavailableError) {
      throw new McpToolError(
        'audit_unavailable',
        'The audit log is unavailable, so no data was returned. Try again in a minute.',
      );
    }
    throw err;
  }
}

/**
 * A view of a transaction client that (a) lets `$transaction` JOIN the open transaction,
 * so an action that opens its own stays atomic with the confirmation consume and its
 * audit row, and (b) counts audit rows written through it, so a write tool that returns
 * without auditing is refused and rolled back (fail closed).
 */
export function joinTransaction(tx: object, state: AuditState): PrismaClient {
  const bindMaybe = (target: object, value: unknown) =>
    typeof value === 'function' ? (value as (...a: unknown[]) => unknown).bind(target) : value;

  const wrapAuditDelegate = (delegate: object) =>
    new Proxy(delegate, {
      get(target, key) {
        const value = Reflect.get(target, key, target);
        if (key === 'create' && typeof value === 'function') {
          return async (...args: unknown[]) => {
            const row = (await (value as (...a: unknown[]) => Promise<unknown>).apply(
              target,
              args,
            )) as { id?: unknown } | null;
            state.writes += 1;
            state.lastId = row?.id !== undefined && row.id !== null ? String(row.id) : null;
            return row;
          };
        }
        return bindMaybe(target, value);
      },
    });

  const self: PrismaClient = new Proxy(tx, {
    get(target, key) {
      if (key === JOINED_TX) {
        return true; // tells withTxRetry not to retry inside this (already aborted) transaction
      }
      if (key === '$transaction') {
        return (arg: unknown) =>
          typeof arg === 'function'
            ? (arg as (c: PrismaClient) => Promise<unknown>)(self)
            : Promise.all(arg as unknown[]);
      }
      const value = Reflect.get(target, key, target);
      if (key === 'auditLog' && value !== null && typeof value === 'object') {
        return wrapAuditDelegate(value);
      }
      return typeof key === 'string' && key.startsWith('$') ? bindMaybe(target, value) : value;
    },
  }) as unknown as PrismaClient;
  return self;
}

/**
 * Tools whose domain function takes the ordered admin-set lock (`setOrgRole`). Only these
 * pay for locking every admin row in `assertLiveInTx` (REVIEW-final N7). Add a tool here
 * when its action calls `lockActiveAdmins`.
 */
const ADMIN_SET_TOOLS: ReadonlySet<string> = new Set(['admin_set_org_role']);

// ── prepare (HTTP layer) ──────────────────────────────────────────────────────

export type PrepareArgs = {
  env: CallEnv;
  principal: McpPrincipal;
  sessionId: string;
  meta: RequestMeta;
  logger: McpLogger;
  name: string;
  rawArgs: unknown;
  signal: AbortSignal;
};

function insufficient(
  principal: McpPrincipal,
  required: readonly Scope[],
  missing: Scope[],
): PrepareResult {
  return {
    held: principal.channel.scopes,
    kind: 'insufficient_scope',
    missing,
    required: [...required],
  };
}

export async function prepareToolCall(args: PrepareArgs): Promise<PrepareResult> {
  const { env, principal } = args;
  const tool = env.deps.registry.get(args.name);
  if (!tool) {
    return { kind: 'unknown_tool' };
  }
  const meta = tool.meta;
  const held = principal.channel.scopes;
  const base = {
    decision: null,
    denied: null,
    early: null,
    facts: undefined,
    input: undefined,
    inputIssues: null,
    logger: args.logger,
    meta: args.meta,
    principal,
    sessionId: args.sessionId,
    tier: meta.tier,
    tool,
  } satisfies PreparedCall;
  const ready = (over: Partial<PreparedCall>): PrepareResult => ({
    kind: 'ready',
    prepared: { ...base, ...over },
  });

  // 1. Per-user call budget first: everything below may touch the database.
  const calls = env.deps.limiter.consume(
    `mcp:calls:${principal.userId}`,
    rateRules(env.deps.config).calls,
  );
  if (!calls.allowed) {
    return ready({ early: limitedError(calls.retryAfterS) });
  }

  // 2. Static scopes (no database).
  const staticMissing = missingScopes(held, staticScopes(meta));
  if (staticMissing.length > 0) {
    return insufficient(principal, staticScopes(meta), staticMissing);
  }

  // 3. Input. A parse failure is reported by `executeCall` after the role checks; scope
  //    needs beyond the static ones cannot be known without a valid input.
  const parsed = meta.input.safeParse(args.rawArgs ?? {});
  if (!parsed.success) {
    return ready({
      inputIssues: describeInputIssues(meta.input, parsed.error.issues),
    });
  }
  const input = parsed.data as unknown;

  const parts = (access: unknown, accessPath: ToolCtx['accessPath']): CtxParts => ({
    access,
    accessPath,
    audit: newAuditState(),
    db: env.deps.db,
    env,
    input,
    inTx: false,
    prepared: base,
    signal: args.signal,
  });

  try {
    // 4. Facts, resolved BEFORE the scope check, then scopesFor / tierFor.
    let facts: ToolFacts | undefined;
    if (tool.options.resolveFacts) {
      facts = await tool.options.resolveFacts(await makeCtx(parts(undefined, null)), input);
    }
    const required = requiredScopes(meta, input, facts ? { facts } : {});
    const missing = missingScopes(held, required);
    if (missing.length > 0) {
      return insufficient(principal, required, missing);
    }
    const tier = resolveTier(meta, input, facts);

    // 5. Role predicate: org-level rules here, target-dependent rules through resolveAccess.
    const orgPredicate = orgRolePredicate(meta.access);
    if (orgPredicate && !orgPredicate(principal.orgRole)) {
      return ready({
        denied: deniedError('forbidden', meta.access),
        facts,
        input,
        tier,
      });
    }
    let decision: PreparedCall['decision'] = null;
    if (tool.options.resolveAccess) {
      const d = await tool.options.resolveAccess(await makeCtx(parts(undefined, null)), input);
      if (!d.ok) {
        return ready({ denied: deniedError(d.reason, meta.access), facts, input, tier });
      }
      decision = d;
      // 6. Admin-bypass scopes: access that came only from the ORG_ADMIN rule needs more.
      if (d.path === 'admin_bypass') {
        const withBypass = requiredScopes(meta, input, {
          adminBypass: true,
          ...(facts ? { facts } : {}),
        });
        const missingBypass = missingScopes(held, withBypass);
        if (missingBypass.length > 0) {
          return insufficient(principal, withBypass, missingBypass);
        }
      }
    }
    return ready({ decision, facts, input, tier });
  } catch (err) {
    args.logger.error({ err: safeError(err), tool: meta.name }, 'mcp.prepare_failed');
    return ready({
      early: err instanceof McpToolError ? err : new McpToolError('internal', INTERNAL_ERROR_TEXT),
      input,
    });
  }
}

/**
 * What each access rule needs, for a refusal. A missing target and a hidden one get the same
 * text (chosen from the rule alone), so an error never says whether a target exists.
 */
const NOT_FOUND_TEXT: Partial<Record<AccessRuleId, string>> = {
  lead: 'Not found, or not yours to see. Take the team from team_list and people or sessions from its other tools. Members who do not share with the team are not shown.',
  lead_strict:
    'Not found, or not yours to see. You must lead the team, and the member must share transcripts with it. Take names from team_list and team_get_roster.',
  org_session:
    'Not found, or not yours to see. This needs the org admin role or an active access grant for the session. An investigator can ask for one with grants_request.',
  owner: 'Not found among your own data. Take the id from the matching me_list tool.',
};
const ROLE_NEEDED: Partial<Record<AccessRuleId, string>> = {
  admin: 'Only an org admin can use this tool.',
  lead: 'Only a team lead or an org admin can use this tool.',
  requester: 'Only an org admin or an investigator can use this tool.',
  viewer: 'Only an org admin, an investigator or an org viewer can use this tool.',
};

function deniedError(reason: string, rule: AccessRuleId): McpToolError {
  return reason === 'not_found'
    ? new McpToolError(
        'not_found',
        NOT_FOUND_TEXT[rule] ?? 'Not found. List the items again and use an id from that list.',
      )
    : new McpToolError(
        'forbidden',
        `${ROLE_NEEDED[rule] ?? 'Your role does not allow this.'} Do not retry; an org admin can change roles.`,
      );
}

// ── execute (inside the SDK handler) ──────────────────────────────────────────

export type ToolResultPayload = {
  structured: Record<string, unknown>;
  text: string;
};

function checkClassLimit(env: CallEnv, userId: string, rate: RateClass, maxBytes: number): number {
  // Returns the bytes reserved for the transcript class (0 otherwise).
  const rules = rateRules(env.deps.config);
  const limiter = env.deps.limiter;
  if (rate === 'expensive') {
    const d = limiter.consume(`mcp:expensive:${userId}`, rules.expensive);
    if (!d.allowed) {
      throw limitedError(d.retryAfterS);
    }
  } else if (rate === 'write') {
    const d = limiter.consume(`mcp:writes:${userId}`, rules.writes);
    if (!d.allowed) {
      throw limitedError(d.retryAfterS);
    }
  } else if (rate === 'transcript') {
    // Reserve the worst case up front (a page can be at most `maxBytes`), refund after.
    // A result goes out twice (structuredContent + the fenced text), so the worst case is
    // two copies of the cap.
    const worst = maxBytes * 2;
    const d = limiter.consume(`mcp:transcript:${userId}`, rules.transcript, worst);
    if (!d.allowed) {
      throw limitedError(d.retryAfterS);
    }
    return worst;
  }
  return 0;
}

function refundTranscript(env: CallEnv, userId: string, reserved: number, used: number): void {
  if (reserved > used) {
    env.deps.limiter.consume(
      `mcp:transcript:${userId}`,
      rateRules(env.deps.config).transcript,
      -(reserved - used),
    );
  }
}

/** Resolve the result of one tools/call. Throws `McpToolError` (mapped by the caller). */
export async function executeCall(
  env: CallEnv,
  prepared: PreparedCall,
  signal: AbortSignal,
): Promise<FinalizedOutput> {
  const { tool, principal } = prepared;
  const meta = tool.meta;

  if (prepared.early) {
    throw prepared.early;
  }
  if (prepared.denied) {
    if (prepared.tier === 2 || meta.tier === 2) {
      prepared.logger.warn(
        { client_id: principal.channel.clientId, tool: meta.name, user_id: principal.userId },
        'mcp.denied',
      );
    }
    throw prepared.denied;
  }
  const reserved = checkClassLimit(env, principal.userId, meta.limits.rate, meta.limits.maxBytes);
  if (prepared.inputIssues) {
    throw new McpToolError(
      'invalid_input',
      'Some arguments are not valid. Correct what data.issues lists, then call again.',
      {
        issues: prepared.inputIssues,
      },
    );
  }

  const maxBytes = Math.min(meta.limits.maxBytes, MAX_RESULT_BYTES);
  const onInvalid = (paths: string[]) =>
    prepared.logger.error({ paths, tool: meta.name }, 'mcp.invalid_tool_output');

  let result: FinalizedOutput;
  try {
    result =
      meta.kind === 'write'
        ? await executeWrite(env, prepared, signal, maxBytes, onInvalid)
        : await executeRead(env, prepared, signal, maxBytes, onInvalid);
  } catch (err) {
    if (reserved > 0) {
      refundTranscript(env, principal.userId, reserved, 0);
    }
    throw err;
  }
  if (reserved > 0) {
    refundTranscript(env, principal.userId, reserved, result.wireTotal);
  }
  return result;
}

function baseParts(
  env: CallEnv,
  prepared: PreparedCall,
  signal: AbortSignal,
  over: Partial<CtxParts> = {},
): CtxParts {
  return {
    access: prepared.decision?.value,
    accessPath: prepared.decision?.path ?? null,
    audit: newAuditState(),
    db: env.deps.db,
    env,
    input: prepared.input,
    inTx: false,
    prepared,
    signal,
    ...over,
  };
}

async function executeRead(
  env: CallEnv,
  prepared: PreparedCall,
  signal: AbortSignal,
  maxBytes: number,
  onInvalid: (paths: string[]) => void,
): Promise<FinalizedOutput> {
  const { tool } = prepared;
  const meta = tool.meta;
  const parts = baseParts(env, prepared, signal);
  const ctx = await makeCtx(parts);

  if (meta.audit === 'before_read') {
    // Intents the access decision says the caller must write, awaited before any read.
    for (const intent of prepared.decision?.audit ?? []) {
      await ctx.auditRead({ ...intent });
    }
  }

  const raw = await tool.handler(ctx, prepared.input);

  if (meta.audit === 'before_read' && !parts.audit.audited) {
    prepared.logger.error({ tool: meta.name }, 'mcp.read_not_audited');
    throw new McpToolError(
      'audit_unavailable',
      'The audit log is unavailable, so no data was returned. Try again in a minute.',
    );
  }
  return finalizeOutput(meta.output, raw, maxBytes, onInvalid);
}

async function executeWrite(
  env: CallEnv,
  prepared: PreparedCall,
  signal: AbortSignal,
  maxBytes: number,
  onInvalid: (paths: string[]) => void,
): Promise<FinalizedOutput> {
  const { deps } = env;
  const { tool, principal } = prepared;
  const meta = tool.meta;
  const input = prepared.input as { confirm?: boolean; confirm_token?: string };
  const binding = {
    clientId: principal.channel.clientId,
    familyId: principal.channel.familyId,
    mcpSessionId: prepared.sessionId,
    tool: meta.name,
    userId: principal.userId,
  };
  const argsHash = await argsHashOf(prepared.input);

  // ── confirm:false → preview ────────────────────────────────────────────────
  if (input.confirm !== true) {
    const ctx = await makeCtx(baseParts(env, prepared, signal));
    const preview = await tool.options.preview?.(ctx, prepared.input);
    if (!preview) {
      throw new McpToolError('internal', 'This tool cannot be previewed.');
    }
    const issued = await issuePreview(
      deps.db,
      {
        ...binding,
        argsHash,
        beforeHash: preview.beforeHash ?? null,
        now: deps.now(),
        summary: {
          diff: preview.diff,
          targets: preview.targets ?? [],
          title: meta.title,
          tool: meta.name,
          will_change: preview.will_change,
        },
        tier: prepared.tier,
      },
      deps.config.web_public_url,
    );
    return finalizeOutput(
      meta.output,
      {
        approval_required: issued.tier === 2,
        ...(issued.approvalUrl ? { approval_url: issued.approvalUrl } : {}),
        confirm_token: issued.token,
        diff: preview.diff,
        expires_in: issued.expiresInS,
        status: 'preview',
        tier: issued.tier,
        will_change: preview.will_change,
      },
      maxBytes,
      onInvalid,
    );
  }

  // ── confirm:true → apply inside one transaction ────────────────────────────
  const orgPredicate = orgRolePredicate(meta.access);
  // One retry on a lost deadlock / serialization race (40P01, 40001, Prisma P2034). The
  // confirmation consume, the handler's writes and the audit rows are all inside this
  // one transaction, so a rolled-back attempt leaves the token unconsumed and no audit
  // row behind; per-attempt state (`newAuditState`) is built inside the callback.
  return withTxRetry(() =>
    deps.db.$transaction(async (rawTx) => {
      const state = newAuditState();
      const tx = joinTransaction(rawTx, state);

      // 1. The actor, token and family are still valid NOW (F8).
      await assertLiveInTx(rawTx, principal, orgPredicate, {
        lockAdminSet: ADMIN_SET_TOOLS.has(meta.name),
      });

      // 2. Access is still granted NOW (a demoted team lead is refused at write time).
      let accessValue: unknown = prepared.decision?.value;
      let accessPath = prepared.decision?.path ?? null;
      const txParts = baseParts(env, prepared, signal, {
        access: accessValue,
        accessPath,
        audit: state,
        db: tx,
        inTx: true,
      });
      let ctx = await makeCtx(txParts);
      if (tool.options.resolveAccess) {
        const decision = await tool.options.resolveAccess(ctx, prepared.input);
        if (!decision.ok) {
          throw deniedError(decision.reason, meta.access);
        }
        if (
          decision.path === 'admin_bypass' &&
          !holdsScopes(
            principal.channel.scopes,
            requiredScopes(meta, prepared.input, {
              adminBypass: true,
              ...(prepared.facts ? { facts: prepared.facts } : {}),
            }),
          )
        ) {
          throw new McpToolError(
            'forbidden',
            'Your access changed, so nothing was done. Reconnect, or ask an org admin about your role.',
          );
        }
        accessValue = decision.value;
        accessPath = decision.path;
        ctx = await makeCtx({ ...txParts, access: accessValue, accessPath });
      }

      // 3. Before-image recomputed in the same transaction, then the one-shot consume.
      const recomputed = tool.options.beforeImage
        ? await tool.options.beforeImage(ctx, prepared.input)
        : null;
      const consumed = await consumeInTx(tx, {
        ...binding,
        argsHash,
        liveTier: prepared.tier,
        now: deps.now(),
        recomputedBeforeHash: recomputed,
        token: input.confirm_token,
      });
      // Expose the consumed confirmation's tier so `assertTierHeld` can check the approval
      // that was actually consumed, not only the scope (review F5).
      ctx = await makeCtx({
        ...txParts,
        access: accessValue,
        accessPath,
        consumedTier: consumed.tier,
      });

      // 4. Decision-mandated audit rows, then the handler.
      for (const intent of decisionAudit(prepared)) {
        await ctx.auditWrite({ ...intent });
      }
      const raw = await tool.handler(ctx, prepared.input);

      // 5. Fail closed: a write that wrote no audit row is rolled back.
      if (meta.auditAction !== null && state.writes === 0) {
        prepared.logger.error({ tool: meta.name }, 'mcp.write_not_audited');
        throw new McpToolError(
          'audit_unavailable',
          'The change could not be recorded in the audit log, so it was undone. Tell the user and stop.',
        );
      }
      return finalizeOutput(meta.output, raw, maxBytes, onInvalid);
    }, WRITE_TX_OPTIONS),
  );
}

function decisionAudit(prepared: PreparedCall) {
  return prepared.decision?.audit ?? [];
}
