import {
  beforeImageMatches,
  type ConfirmationTier,
  consumeConfirmation,
  createConfirmation,
  hashCanonicalArgs,
  sha256Hex,
} from '@ai-agents-observability/oauth';

import { McpToolError } from '../server/errors';

/**
 * Server-issued one-time confirmations for write tools (docs/mcp/DESIGN.md 4.3).
 *
 * Elicitation is NOT consulted anywhere here. A write is previewed (`confirm:false`),
 * which stores a row and returns an opaque token; it is applied (`confirm:true`) by
 * consuming that row inside the write transaction, matching tool + canonical-args
 * hash + user + client + family + MCP session. A tier-2 row additionally needs the
 * out-of-band web approval (`approved_at`), which a client cannot supply.
 */

/** Fields a client sends to drive the confirm protocol; never part of the args hash. */
const CONFIRM_FIELDS = ['confirm', 'confirm_token'] as const;

/** The arguments a confirmation is bound to: the parsed input without the confirm fields. */
export function confirmableArgs(input: unknown): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (input !== null && typeof input === 'object') {
    for (const [k, v] of Object.entries(input)) {
      if (!(CONFIRM_FIELDS as readonly string[]).includes(k)) {
        out[k] = v;
      }
    }
  }
  return out;
}

export function argsHashOf(input: unknown): Promise<string> {
  return hashCanonicalArgs(confirmableArgs(input));
}

/** Where a tier-2 approver goes: the web approval page, on the web hostname. */
export function approvalUrl(webPublicUrl: string, confirmationId: string): string {
  return `${webPublicUrl}/oauth/approve?c=${encodeURIComponent(confirmationId)}`;
}

export type ConfirmBinding = {
  userId: string;
  clientId: string;
  familyId: string;
  mcpSessionId: string;
  tool: string;
};

export type PreviewParams = ConfirmBinding & {
  argsHash: string;
  beforeHash: string | null;
  tier: ConfirmationTier;
  /** Server-rendered ids and quoted values for the approval page. */
  summary: unknown;
  now?: Date;
};

export type IssuedPreview = {
  id: string;
  token: string;
  tier: ConfirmationTier;
  expiresInS: number;
  approvalUrl: string | undefined;
};

type Db = Parameters<typeof createConfirmation>[0];
type TxDb = Parameters<typeof consumeConfirmation>[0];

/** Create the confirmation row for a preview and describe it for the response. */
export async function issuePreview(
  db: Db,
  params: PreviewParams,
  webPublicUrl: string,
): Promise<IssuedPreview> {
  const now = params.now ?? new Date();
  const created = await createConfirmation(db, {
    argsHash: params.argsHash,
    beforeHash: params.beforeHash ?? undefined,
    clientId: params.clientId,
    familyId: params.familyId,
    mcpSessionId: params.mcpSessionId,
    now,
    summary: params.summary,
    tier: params.tier,
    tool: params.tool,
    userId: params.userId,
  });
  return {
    approvalUrl: params.tier === 2 ? approvalUrl(webPublicUrl, created.id) : undefined,
    expiresInS: Math.max(0, Math.floor((created.expiresAt.getTime() - now.getTime()) / 1000)),
    id: created.id,
    tier: created.tier,
    token: created.token,
  };
}

export type ConsumeParams = ConfirmBinding & {
  token: string | undefined;
  argsHash: string;
  /** Recomputed before-image hash, or null when the tool has none. */
  recomputedBeforeHash: string | null;
  /**
   * The tier computed for THIS apply call. A confirmation approved at a lower tier must not
   * apply a change whose live tier is higher (the target became a security control since the
   * preview): refused before anything is consumed.
   */
  liveTier?: ConfirmationTier;
  now?: Date;
};

/**
 * Consume the confirmation INSIDE the write transaction (`tx`). Throws:
 *  - `declined` for a tier-2 token the user denied on the approval page;
 *  - `confirmation_required` for a missing, unknown, foreign, replayed, expired or
 *    argument-mismatched token (never a silent pass);
 *  - `approval_required` for a tier-2 token whose web approval has not happened;
 *  - `conflict` when the before-image changed since the preview.
 */
export async function consumeInTx(
  tx: TxDb,
  params: ConsumeParams,
): Promise<{ id: string; tier: 1 | 2 }> {
  const now = params.now ?? new Date();
  if (!params.token) {
    throw new McpToolError(
      'confirmation_required',
      'Call this tool with confirm:false first, then repeat the call with confirm:true and the returned confirm_token.',
    );
  }

  // Diagnose BEFORE consuming so an unapproved tier-2 token gets the right error.
  // Authority stays with the conditional UPDATE below; this read only chooses the message.
  const row = await tx.oAuthConfirmation.findUnique({
    select: {
      approvedAt: true,
      consumedAt: true,
      expiresAt: true,
      tier: true,
      tool: true,
      userId: true,
    },
    where: { tokenHash: await sha256Hex(params.token) },
  });
  if (
    row &&
    row.userId === params.userId &&
    row.tool === params.tool &&
    row.tier === 2 &&
    !row.approvedAt &&
    !row.consumedAt &&
    row.expiresAt.getTime() > now.getTime()
  ) {
    throw new McpToolError(
      'approval_required',
      'This change needs approval in the web app. Ask the user to open the approval_url from the preview and approve it, then repeat this call.',
    );
  }

  if (
    row &&
    params.liveTier !== undefined &&
    row.tier < params.liveTier &&
    row.userId === params.userId &&
    row.tool === params.tool &&
    !row.consumedAt &&
    row.expiresAt.getTime() > now.getTime()
  ) {
    throw new McpToolError(
      'approval_required',
      'This change now needs approval in the web app; it was not approved at this level. Preview it again to get an approval_url.',
    );
  }

  const consumed = await consumeConfirmation(tx, {
    argsHash: params.argsHash,
    clientId: params.clientId,
    familyId: params.familyId,
    mcpSessionId: params.mcpSessionId,
    now,
    token: params.token,
    tool: params.tool,
    userId: params.userId,
  });
  if (!consumed) {
    const spent = row?.userId === params.userId && row.tool === params.tool ? row : null;
    if (spent?.consumedAt && spent.tier === 2 && !spent.approvedAt) {
      throw new McpToolError(
        'declined',
        'The user denied this change in the web app. Do not try it again unless the user asks for it.',
      );
    }
    if (spent?.consumedAt) {
      throw new McpToolError(
        'confirmation_required',
        'This confirm_token was already used, so the change was probably applied. Read the current state before you preview again.',
      );
    }
    if (spent && spent.expiresAt.getTime() <= now.getTime()) {
      throw new McpToolError(
        'confirmation_required',
        'This confirm_token expired and nothing was changed. If the user still wants the change, preview it again with confirm:false.',
      );
    }
    throw new McpToolError(
      'confirmation_required',
      'This confirm_token does not belong to these arguments, or to this connection. Send the same arguments as the preview, or preview again with confirm:false.',
    );
  }
  if (!beforeImageMatches(consumed.beforeHash, params.recomputedBeforeHash)) {
    throw new McpToolError(
      'conflict',
      'The target changed since the preview, so nothing was done. Preview again and show the user the new preview.',
    );
  }
  // The consume above only matches a tier-2 row that has `approved_at`, so a consumed row
  // of tier 2 is an approved one. A row we could not read before consuming is reported as 1.
  return { id: consumed.id, tier: row?.tier === 2 ? 2 : 1 };
}
