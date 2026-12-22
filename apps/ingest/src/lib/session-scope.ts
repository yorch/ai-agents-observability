import { createHash } from 'node:crypto';

import { Prisma } from '@ai-agents-observability/db';

type RawDb = {
  $queryRaw: <T>(query: Prisma.Sql) => Promise<T>;
};

/**
 * Session ids are chosen by clients, but `sessions.session_id` is globally unique, so
 * without a rule here a developer could write into (or claim first, and so block) a
 * colleague's session just by sending its id.
 *
 * The rule: an id belongs to the first user who stored it. Anyone else sending the same
 * id gets their own session under a deterministic per-user id instead. Nothing is
 * rejected, so a squatted id costs its real owner nothing but a different session id,
 * and the squatter's events only ever touch the squatter's session.
 *
 * Derived ids are UUID version 8 (RFC 9562 "custom"), which no agent emits. An incoming
 * v8 id is therefore always re-derived and never stored as sent, which is what stops a
 * user pre-claiming the derived id of somebody else.
 */
export function scopedSessionId(userId: string, sessionId: string): string {
  const bytes = createHash('sha256')
    .update(`session-scope:${userId.toLowerCase()}:${sessionId.toLowerCase()}`)
    .digest()
    .subarray(0, 16);
  bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x80;
  bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80;
  const hex = bytes.toString('hex');
  return [
    hex.slice(0, 8),
    hex.slice(8, 12),
    hex.slice(12, 16),
    hex.slice(16, 20),
    hex.slice(20),
  ].join('-');
}

function isDerivedForm(sessionId: string): boolean {
  return sessionId[14] === '8';
}

/** Maps each id a client sent to the id this user's rows are stored under. */
export async function resolveSessionIds(
  db: RawDb,
  userId: string,
  sessionIds: Iterable<string>,
): Promise<Map<string, string>> {
  const scoped = new Map<string, string>();
  for (const id of sessionIds) {
    scoped.set(id, scopedSessionId(userId, id));
  }
  if (scoped.size === 0) {
    return scoped;
  }

  const candidates = [...scoped].flat();
  // run-kind-exempt: ownership lookup on the ingest write path. It asks who a row
  // belongs to, whatever kind of run produced it.
  const rows = await db.$queryRaw<{ session_id: string; user_id: string }[]>(Prisma.sql`
    SELECT session_id::text AS session_id, user_id::text AS user_id
    FROM sessions
    WHERE session_id = ANY(${candidates}::uuid[])
  `);
  const ownerOf = new Map(rows.map((r) => [r.session_id, r.user_id]));

  const resolved = new Map<string, string>();
  for (const [id, own] of scoped) {
    const owner = ownerOf.get(id.toLowerCase());
    // A session already moved to the derived id stays there, even if the original
    // holder's row is later erased; otherwise its events would split in two.
    const useScoped =
      isDerivedForm(id) || ownerOf.has(own) || (owner !== undefined && owner !== userId);
    resolved.set(id, useScoped ? own : id);
  }
  return resolved;
}

/**
 * Thrown when another user stored a session id between {@link resolveSessionIds} and the
 * upsert. The transaction rolls back, and running it again resolves to the derived id.
 */
export class SessionOwnerRaceError extends Error {
  override readonly name = 'SessionOwnerRaceError';

  constructor() {
    super('A session id in this batch was claimed by another user concurrently');
  }
}
