import type {
  AccessPath,
  AuditIntent,
  Decision,
  RequestMeta,
} from '@ai-agents-observability/access';
import type { ActionCtx } from '@ai-agents-observability/actions';
import type { AuditAction, PrismaClient } from '@ai-agents-observability/db';
import type { AnyToolMeta, ToolFacts, Untrusted } from '@ai-agents-observability/schemas';

import type { McpPrincipal } from '../auth/verify';
import type { McpLogger } from '../lib/logger';

/** One before/after cell in a write preview. Free text must be wrapped with `asUntrusted`. */
export type DiffValue = number | boolean | null | Untrusted;

export type DiffEntry = { field: string; before: DiffValue; after: DiffValue };

/**
 * What a write tool says it WOULD do. `will_change` is a fixed, server-rendered
 * sentence (no recorded text); user-controlled text appears only inside `diff` as
 * untrusted values.
 */
export type ToolPreview = {
  will_change: string;
  diff: DiffEntry[];
  /** Ids of the targets, shown on the web approval page for tier-2 writes. */
  targets?: string[];
  /**
   * Hash of the target rows' current state (for example `hashBeforeImage(row)`). When set,
   * the tool MUST also supply `beforeImage`, which recomputes it inside the write
   * transaction; a mismatch is `conflict`.
   */
  beforeHash?: string | null;
};

/** Cursor helper already bound to this user, this tool and the call's filter arguments. */
export type BoundCursor = {
  encode(payload: unknown): Promise<string>;
  decode<T = unknown>(token: string): Promise<T>;
};

export type ToolAuditIntent = Omit<AuditIntent, 'action' | 'actorUserId'> & {
  /** Defaults to the tool's `auditAction`. */
  action?: AuditAction;
};

/**
 * What every handler receives. Handlers never see the raw bearer token, only the
 * verified principal.
 *
 * For a write tool applying a confirmed change, `db` and `allRunsDb` are the SAME
 * interactive-transaction client (the confirmation has been consumed and the actor
 * re-verified in it); `$transaction` on it joins that transaction, so an action that
 * opens its own transaction stays atomic with the consumption and its audit row.
 */
export type ToolCtx<A = unknown> = {
  principal: McpPrincipal;
  db: PrismaClient;
  allRunsDb(reason: string): PrismaClient;
  meta: RequestMeta;
  signal: AbortSignal;
  tool: string;
  sessionId: string;
  logger: McpLogger;
  now(): Date;
  /** The `value` of the decision `resolveAccess` returned (undefined when the tool has none). */
  access: A;
  /** How access was obtained; `null` when the tool has no `resolveAccess`. */
  accessPath: AccessPath | null;
  /** True while running inside the confirmed-write transaction. */
  inTx: boolean;
  /**
   * Tier of the confirmation row consumed to apply this write (2 means a web approval was
   * recorded); null outside a confirmed write.
   */
  consumedTier: 1 | 2 | null;
  cursor: BoundCursor;
  /**
   * Fail-closed audit for a sensitive READ ("A" tools). Awaits the row; on failure it
   * throws `audit_unavailable` and nothing is returned. `VIEW_TRANSCRIPT` is written once
   * per (actor, session, token jti). A `before_read` tool that returns without an audit
   * row having been written is refused.
   */
  auditRead(intent?: ToolAuditIntent): Promise<void>;
  /**
   * Call-start audit row for a sensitive READ whose per-call budget is counted from the
   * audit log. One transaction: `guard(tx)` runs first (it may take a lock and count, and
   * may throw an `McpToolError` to refuse), then the row is inserted, so concurrent calls
   * by one actor are serialised and an errored call still leaves its row. Any other failure
   * is `audit_unavailable`. Counts as the read's audit row.
   */
  reserveAuditRead(
    intent: ToolAuditIntent | undefined,
    guard: (tx: PrismaClient) => Promise<void>,
  ): Promise<void>;
  /** Audit row in the write transaction (rolls back with the data). */
  auditWrite(intent?: ToolAuditIntent): Promise<void>;
  /** Id of the most recent audit row written in this call (for the `audit_log_id` field). */
  auditLogId(): string | null;
  /**
   * Open a stored transcript object as a stream of decompressed NDJSON. Rejects when the
   * server has no object store configured, or the object cannot be read.
   */
  openTranscript(key: string): Promise<ReadableStream<Uint8Array>>;
  /** The org-wide retention settings ingest enforces, to say what a change would delete. */
  retention: { defaultDays: number; maxDays: number };
  /** Names of the registered tools this principal could plausibly call (scope and role only). */
  effectiveTools(): string[];
  /** The ActionCtx for calling packages/actions with MCP policy; `db` is the tx for writes. */
  actionCtx(): ActionCtx;
};

/** Facts, access resolution, preview and before-image hooks a tool may supply. */
export type ToolOptions<I = unknown, A = unknown> = {
  /**
   * Resolve database facts the scope or tier depends on (e.g. "is this alert rule a
   * security control"). Runs BEFORE the scope check; absent facts are treated as the
   * dangerous answer, so a tool whose `scopesFor`/`tierFor` read facts must supply this.
   */
  resolveFacts?(ctx: ToolCtx, input: I): Promise<ToolFacts>;
  /**
   * Resolve target-dependent access (`lead`, `lead_strict`, `org_session`, and optionally
   * `owner`) with the packages/access decision functions. REQUIRED for the first three.
   * The decision's `path` drives the admin-bypass scope step and its `audit` intents are
   * written by the pipeline for `before_read` tools.
   */
  resolveAccess?(ctx: ToolCtx, input: I): Promise<Decision<A>>;
  /** Describe the change for `confirm:false`. REQUIRED for write tools. */
  preview?(ctx: ToolCtx<A>, input: I): Promise<ToolPreview>;
  /** Recompute the before-image hash inside the write transaction (rows locked). */
  beforeImage?(ctx: ToolCtx<A>, input: I): Promise<string | null>;
};

export type RegisteredTool = {
  readonly meta: AnyToolMeta;
  /** Type-erased: `defineTool` is the only constructor and keeps the typed form at the call site. */
  readonly handler: (ctx: ToolCtx, input: unknown) => Promise<unknown>;
  readonly options: ToolOptions;
};
