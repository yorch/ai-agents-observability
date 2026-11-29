import { isFamilyRevoked, type Tx } from '@ai-agents-observability/oauth';

import { McpToolError } from '../server/errors';
import type { McpPrincipal } from './verify';

/**
 * Re-verify the actor INSIDE a write transaction (docs/mcp/DESIGN.md 3.2 and 4.5,
 * review F8). The principal's role was read at the start of the request; between that
 * read and the write an admin may have demoted or deactivated the user, or the token
 * or its family may have been revoked. A pending tier-2 approval can sit for minutes,
 * so none of that can be assumed.
 *
 *  1. The user row is read `FOR SHARE`: a concurrent demotion or deactivation either
 *     commits first (and is seen here) or waits behind this transaction.
 *  2. The access token row and its family are re-checked, exactly as at request start.
 *
 * Any mismatch is `forbidden` and the caller's transaction rolls back before data
 * changes. Domain functions take an actor id and never a role (F8); the live role
 * returned here is only used for the tool's own org-level predicate.
 */

export type LiveActor = { userId: string; orgRole: string };

type UserLockRow = { org_role: string; deactivated_at: Date | null };

export async function assertLiveInTx(
  tx: Tx,
  principal: McpPrincipal,
  need: ((role: string) => boolean) | null,
): Promise<LiveActor> {
  const forbidden = () =>
    new McpToolError('forbidden', 'Your access changed; the call was refused.');

  const rows = await tx.$queryRaw<UserLockRow[]>`
    SELECT org_role::text AS org_role, deactivated_at
      FROM users
     WHERE id = ${principal.userId}::uuid
       FOR SHARE`;
  const user = rows[0];
  if (!user || user.deactivated_at) {
    throw forbidden();
  }
  if (need && !need(user.org_role)) {
    throw forbidden();
  }

  const channel = principal.channel;
  const token = await tx.oAuthToken.findUnique({ where: { id: channel.jti } });
  if (
    token?.kind !== 'ACCESS' ||
    token.revokedAt ||
    token.userId !== principal.userId ||
    token.clientId !== channel.clientId ||
    token.familyId !== channel.familyId ||
    (await isFamilyRevoked(tx, channel.familyId))
  ) {
    throw forbidden();
  }
  return { orgRole: user.org_role, userId: principal.userId };
}
