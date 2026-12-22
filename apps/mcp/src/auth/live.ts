import { lockActiveAdmins } from '@ai-agents-observability/actions';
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
 *  1. The user row is locked `FOR NO KEY UPDATE`, once and first (REVIEW-db B2): a
 *     concurrent demotion or deactivation either commits first (and is seen here) or
 *     waits behind this transaction. It is NOT `FOR SHARE`: every domain write then
 *     locks or updates the same row, and two transactions that each hold SHARE and then
 *     upgrade deadlock. For an ORG ADMIN the lock is the ordered admin-set lock
 *     (`lockActiveAdmins`, by id), the same sequence `setOrgRole` takes, so two admins
 *     writing at once cannot take admin rows in opposite orders. That set lock is taken
 *     only when `lockAdminSet` is true (the tool changes admin membership or role).
 *  2. The access token row is locked `FOR SHARE` and re-checked, and its family is
 *     re-checked (REVIEW-db M2): a revocation (`revokeFamily`, `revokeConsent`) updates
 *     that row, so it waits for this write to commit instead of landing unnoticed
 *     between the check and the write.
 *
 * Any mismatch is `forbidden` and the caller's transaction rolls back before data
 * changes. Domain functions take an actor id and never a role (F8); the live role
 * returned here is only used for the tool's own org-level predicate.
 */

export type LiveActor = { userId: string; orgRole: string };

type UserLockRow = { org_role: string; deactivated_at: Date | null };
type TokenLockRow = {
  kind: string;
  user_id: string;
  client_id: string;
  family_id: string;
  revoked_at: Date | null;
};

export async function assertLiveInTx(
  tx: Tx,
  principal: McpPrincipal,
  need: ((role: string) => boolean) | null,
  opts: { lockAdminSet?: boolean } = {},
): Promise<LiveActor> {
  // Only a write whose domain function takes the ordered admin-set lock itself
  // (`setOrgRole`, i.e. a change to admin membership or role) must take it here first so
  // the order matches. Every other admin write needs just its own row, so one admin's
  // `me_*` or alert write no longer stalls every other admin (REVIEW-final N7).
  const lockAdminSet = opts.lockAdminSet ?? true;
  const forbidden = () =>
    new McpToolError(
      'forbidden',
      'Your access changed, so nothing was done. Reconnect, or ask an org admin about your role.',
    );

  // Unlocked probe: only decides WHICH lock order to take. The authoritative read is
  // the locked one below, so a role change between the two is still caught.
  const probe = await tx.$queryRaw<UserLockRow[]>`
    SELECT org_role::text AS org_role, deactivated_at
      FROM users
     WHERE id = ${principal.userId}::uuid`;
  if (lockAdminSet && probe[0]?.org_role === 'ORG_ADMIN' && !probe[0].deactivated_at) {
    const admins = await lockActiveAdmins(tx);
    if (!admins.some((a) => a.id === principal.userId)) {
      throw forbidden(); // demoted or deactivated while we waited for the lock
    }
  }
  const rows = await tx.$queryRaw<UserLockRow[]>`
    SELECT org_role::text AS org_role, deactivated_at
      FROM users
     WHERE id = ${principal.userId}::uuid
       FOR NO KEY UPDATE`;
  const user = rows[0];
  if (!user || user.deactivated_at) {
    throw forbidden();
  }
  if (need && !need(user.org_role)) {
    throw forbidden();
  }

  const channel = principal.channel;
  const tokens = await tx.$queryRaw<TokenLockRow[]>`
    SELECT kind, user_id::text AS user_id, client_id::text AS client_id,
           family_id::text AS family_id, revoked_at
      FROM oauth_tokens
     WHERE id = ${channel.jti}::uuid
       FOR SHARE`;
  const token = tokens[0];
  if (
    token?.kind !== 'ACCESS' ||
    token.revoked_at ||
    token.user_id !== principal.userId ||
    token.client_id !== channel.clientId ||
    token.family_id !== channel.familyId ||
    (await isFamilyRevoked(tx, channel.familyId))
  ) {
    throw forbidden();
  }
  return { orgRole: user.org_role, userId: principal.userId };
}
