import { keyedUuid } from '@ai-agents-observability/auth';
import { findUserForLogin, normalizeEmail, type PrismaClient } from '@ai-agents-observability/db';
import { isUuid } from '@ai-agents-observability/schemas';

const SESSION_IN_LINK =
  /\/sessions\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(?:[/?#]|$)/i;
const LOGIN = /^[a-z0-9][a-z0-9_-]{0,99}$/i;

export type GrantTarget =
  | { error: string; ok: false }
  | {
      /** The login or email as asked for, when the target was named by one. */
      login: string | null;
      ok: true;
      targetSessionId: string | null;
      targetUserId: string | null;
    };

const EMAIL = /^[^\s@[\]]+@[^\s@[\]]+$/;

const invalid = (error: string): GrantTarget => ({ error, ok: false });

/** The session id in a pasted id or session link (any host, any `/…/sessions/<id>` page). */
export function parseSessionRef(raw: string): string | null {
  const value = raw.trim();
  const id = isUuid(value) ? value : SESSION_IN_LINK.exec(value)?.[1];
  return id?.toLowerCase() ?? null;
}

/** A GitHub login as typed: `octocat`, `@octocat` or a profile link. */
export function parseLogin(raw: string): string | null {
  const value = raw
    .trim()
    .replace(/^https?:\/\/[^/]+\//i, '')
    .replace(/^@/, '')
    .replace(/\/$/, '');
  return LOGIN.test(value) ? value.toLowerCase() : null;
}

/**
 * Turns what a requester typed into the ids a grant row stores.
 *
 * A requester must not learn whether an account or session exists, so only the
 * FORMAT can be refused. A login or email that matches nobody still yields an id: a keyed
 * one, so it is the same on every request (like a real user's id would be) and
 * the requester cannot recognise it. Approval closes such a request, because its
 * target does not exist.
 */
export async function resolveGrantTarget(
  db: Pick<PrismaClient, 'user'>,
  input: { scope: string; session: string; user: string },
): Promise<GrantTarget> {
  if (input.scope === 'SINGLE_SESSION') {
    const targetSessionId = parseSessionRef(input.session);
    return targetSessionId
      ? { login: null, ok: true, targetSessionId, targetUserId: null }
      : invalid('Enter a session link or a session ID.');
  }
  if (input.scope !== 'USER_SESSIONS') {
    return invalid('Choose what the access should cover.');
  }
  const typed = input.user.trim();
  if (isUuid(typed)) {
    return { login: null, ok: true, targetSessionId: null, targetUserId: typed.toLowerCase() };
  }
  if (EMAIL.test(typed)) {
    const email = normalizeEmail(typed) as string;
    const placeholder = keyedUuid('grant-target-email', email);
    const user = await findUserForLogin(db, typed);
    return { login: email, ok: true, targetSessionId: null, targetUserId: user?.id ?? placeholder };
  }
  const login = parseLogin(typed);
  if (!login) {
    return invalid('Enter an email address or a GitHub login, such as octocat.');
  }
  const placeholder = keyedUuid('grant-target-login', login);
  // GitHub logins are case-insensitive. `_` is escaped because Prisma compiles an
  // insensitive match to ILIKE, where it is a wildcard.
  const user = await db.user.findFirst({
    select: { id: true },
    where: { githubLogin: { equals: login.replaceAll('_', '\\_'), mode: 'insensitive' } },
  });
  return { login, ok: true, targetSessionId: null, targetUserId: user?.id ?? placeholder };
}
