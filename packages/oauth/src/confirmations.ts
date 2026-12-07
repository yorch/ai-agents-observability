// Step-up confirmations (DESIGN 4.3, REVIEW F7/F21).
//
// `confirm:false` creates a row and returns an opaque 256-bit token (only its sha256
// is stored). The row binds user, client, token family, MCP session, tool, the hash
// of the canonical arguments and a before-image hash. `confirm:true` consumes it
// with ONE conditional UPDATE, intended to run inside the write transaction. Tier-2
// rows additionally need `approved_at`, set only by the web approval page.

import { constantTimeEqual, randomToken, sha256Hex } from './crypto';
import { type DbOrTx, inTx, type Tx, writeAudit } from './db';
import { OAuthError } from './errors';

export const CONFIRMATION_TTL_MS = { 1: 5 * 60_000, 2: 10 * 60_000 } as const;

export type ConfirmationTier = 1 | 2;

/** Deterministic JSON: sorted keys, NFC strings, `undefined` dropped, no NaN/Infinity. */
export function canonicalJson(value: unknown): string {
  const walk = (v: unknown): unknown => {
    if (v === null) {
      return null;
    }
    switch (typeof v) {
      case 'string':
        return v.normalize('NFC');
      case 'boolean':
        return v;
      case 'number':
        if (!Number.isFinite(v)) {
          throw new TypeError('canonicalJson: non-finite number');
        }
        return Object.is(v, -0) ? 0 : v;
      case 'object': {
        if (Array.isArray(v)) {
          return v.map((x) => (x === undefined ? null : walk(x)));
        }
        const out: Record<string, unknown> = {};
        for (const key of Object.keys(v as object).sort()) {
          const child = (v as Record<string, unknown>)[key];
          if (child !== undefined) {
            out[key.normalize('NFC')] = walk(child);
          }
        }
        return out;
      }
      default:
        throw new TypeError(`canonicalJson: unsupported ${typeof v}`);
    }
  };
  // JSON.stringify preserves insertion order, which `walk` made sorted.
  return JSON.stringify(walk(value));
}

/** sha256 hex of the canonical form of a tool's arguments (the `args_hash` column). */
export async function hashCanonicalArgs(args: unknown): Promise<string> {
  return sha256Hex(canonicalJson(args));
}

export type CreateConfirmationInput = {
  userId: string;
  clientId: string;
  familyId: string;
  /** `Mcp-Session-Id` when the transport is stateful. */
  mcpSessionId?: string | undefined;
  tool: string;
  argsHash: string;
  beforeHash?: string | undefined;
  tier: ConfirmationTier;
  /** Server-rendered ids and quoted values for the approval page. */
  summary: unknown;
  now?: Date;
};

export type CreatedConfirmation = {
  id: string;
  /** Plaintext confirm token. Returned once; only its hash is stored. */
  token: string;
  expiresAt: Date;
  tier: ConfirmationTier;
};

export async function createConfirmation(
  db: DbOrTx,
  input: CreateConfirmationInput,
): Promise<CreatedConfirmation> {
  const now = input.now ?? new Date();
  const token = randomToken(32);
  const expiresAt = new Date(now.getTime() + CONFIRMATION_TTL_MS[input.tier]);
  const row = await db.oAuthConfirmation.create({
    data: {
      approvalNonce: input.tier === 2 ? randomToken(32) : null,
      argsHash: input.argsHash,
      beforeHash: input.beforeHash ?? null,
      clientId: input.clientId,
      createdAt: now,
      expiresAt,
      familyId: input.familyId,
      mcpSessionId: input.mcpSessionId ?? null,
      summary: input.summary as never,
      tier: input.tier,
      tokenHash: await sha256Hex(token),
      tool: input.tool,
      userId: input.userId,
    },
  });
  return { expiresAt, id: row.id, tier: input.tier, token };
}

export type ConfirmationForApproval = {
  id: string;
  tool: string;
  summary: unknown;
  clientId: string;
  expiresAt: Date;
  /** Hidden-field value for the approval form. */
  approvalNonce: string;
};

/**
 * What the web approval page renders. Returns null (page: `notFound()`) unless the
 * row belongs to `userId`, is tier 2, and is still pending: not expired, not
 * approved, not consumed. The MCP bearer is irrelevant here by construction.
 */
export async function getConfirmationForApproval(
  db: DbOrTx,
  input: { id: string; userId: string; now?: Date },
): Promise<ConfirmationForApproval | null> {
  const now = input.now ?? new Date();
  if (!isUuidLike(input.id)) {
    return null;
  }
  const row = await db.oAuthConfirmation.findUnique({ where: { id: input.id } });
  if (
    !row ||
    row.userId !== input.userId ||
    row.tier !== 2 ||
    row.approvedAt ||
    row.consumedAt ||
    !row.approvalNonce ||
    row.expiresAt.getTime() <= now.getTime()
  ) {
    return null;
  }
  return {
    approvalNonce: row.approvalNonce,
    clientId: row.clientId,
    expiresAt: row.expiresAt,
    id: row.id,
    summary: row.summary,
    tool: row.tool,
  };
}

/**
 * Record the human's approval of a tier-2 confirmation. Requires the matching
 * single-use `approvalNonce` (constant-time compare), the owning user, and an
 * unexpired, unconsumed, not-yet-approved row. The nonce is cleared, so a replayed
 * POST fails. Never performs the write itself.
 */
export async function approveConfirmation(
  db: DbOrTx,
  input: {
    id: string;
    userId: string;
    approvalNonce: string;
    now?: Date;
    /** Resolved by the web route (trusted-proxy aware); bounded when written. */
    ip?: string | null;
    userAgent?: string | null;
  },
): Promise<void> {
  const now = input.now ?? new Date();
  if (!isUuidLike(input.id)) {
    throw new OAuthError('invalid_request', 'unknown confirmation');
  }
  await inTx(db, async (tx) => {
    const row = await tx.oAuthConfirmation.findUnique({ where: { id: input.id } });
    if (
      !row ||
      row.userId !== input.userId ||
      row.tier !== 2 ||
      row.approvedAt ||
      row.consumedAt ||
      row.expiresAt.getTime() <= now.getTime() ||
      !row.approvalNonce
    ) {
      throw new OAuthError('invalid_request', 'confirmation is not pending');
    }
    if (!constantTimeEqual(row.approvalNonce, input.approvalNonce)) {
      throw new OAuthError('invalid_request', 'approval nonce mismatch');
    }
    const res = await tx.oAuthConfirmation.updateMany({
      data: { approvalNonce: null, approvedAt: now },
      where: {
        approvalNonce: row.approvalNonce,
        approvedAt: null,
        consumedAt: null,
        expiresAt: { gt: now },
        id: row.id,
        userId: input.userId,
      },
    });
    if (res.count !== 1) {
      throw new OAuthError('invalid_request', 'confirmation is not pending');
    }
    await writeAudit(tx, {
      action: 'MCP_STEPUP_APPROVED',
      clientId: row.clientId,
      ip: input.ip,
      justification: row.tool,
      userAgent: input.userAgent,
      userId: input.userId,
    });
  });
}

export type ConsumeConfirmationInput = {
  token: string;
  userId: string;
  clientId: string;
  familyId: string;
  mcpSessionId?: string | undefined;
  tool: string;
  argsHash: string;
  now?: Date;
};

/**
 * Atomically consume a confirmation. Call this INSIDE the write transaction (pass
 * the `tx`): if the write rolls back, so does the consumption. Matches only a row
 * bound to exactly this user, client, family, session (when the row has one), tool
 * and canonical-args hash, that is unexpired and unconsumed, and (tier 2) approved.
 *
 * Returns the stored before-image hash on success, `null` otherwise. `null` means
 * `confirmation_required`: never a silent pass.
 */
export async function consumeConfirmation(
  db: DbOrTx,
  input: ConsumeConfirmationInput,
): Promise<{ beforeHash: string | null; id: string } | null> {
  const now = input.now ?? new Date();
  if (typeof input.token !== 'string' || input.token === '' || input.token.length > 256) {
    return null;
  }
  const tokenHash = await sha256Hex(input.token);
  const res = await db.oAuthConfirmation.updateMany({
    data: { consumedAt: now },
    where: {
      AND: [{ OR: [{ tier: 1 }, { approvedAt: { not: null } }] }],
      argsHash: input.argsHash,
      clientId: input.clientId,
      consumedAt: null,
      expiresAt: { gt: now },
      familyId: input.familyId,
      // A row bound to a session only matches that session; an unbound row matches any.
      // No session id -> only unbound rows. (Never bind a sentinel string: a NUL byte is
      // rejected by Postgres with 22021.)
      OR: input.mcpSessionId
        ? [{ mcpSessionId: null }, { mcpSessionId: input.mcpSessionId }]
        : [{ mcpSessionId: null }],
      tokenHash,
      tool: input.tool,
      userId: input.userId,
    },
  });
  if (res.count !== 1) {
    return null;
  }
  const row = await db.oAuthConfirmation.findUnique({
    select: { beforeHash: true, id: true },
    where: { tokenHash },
  });
  return row ? { beforeHash: row.beforeHash, id: row.id } : null;
}

/** Compare a recomputed before-image with the stored one (constant time). */
export function beforeImageMatches(stored: string | null, recomputed: string | null): boolean {
  if (stored === null || recomputed === null) {
    return stored === recomputed;
  }
  return constantTimeEqual(stored, recomputed);
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
function isUuidLike(v: unknown): v is string {
  return typeof v === 'string' && UUID_RE.test(v);
}

export type { Tx };
