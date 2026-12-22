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

/** What a requester typed to name a person, or null when it is none of these. A format check only. */
export function parseGrantUser(
  raw: string,
): { kind: 'email' | 'id' | 'login'; value: string } | null {
  const typed = raw.trim();
  if (isUuid(typed)) {
    return { kind: 'id', value: typed.toLowerCase() };
  }
  if (EMAIL.test(typed)) {
    return { kind: 'email', value: normalizeEmail(typed) as string };
  }
  const login = parseLogin(typed);
  return login ? { kind: 'login', value: login } : null;
}

/**
 * Turns what a requester typed into the ids a grant row stores.
 *
 * A requester must not learn whether an account or session exists, so only the
 * FORMAT can be refused. A login or email that matches nobody still yields an id, which
 * `placeholderId` makes. Approval closes such a request, because its target does not exist.
 *
 * The id is for the grant row only: never show it to the requester before the approval. Whoever
 * asks by email and then by login could compare the two ids (see `namesGrantTarget`).
 */
export async function resolveGrantTarget(
  db: Pick<PrismaClient, 'user'>,
  input: { scope: string; session: string; user: string },
  placeholderId: (kind: 'email' | 'login', value: string) => string,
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
  const who = parseGrantUser(input.user);
  if (!who) {
    return invalid('Enter an email address or a GitHub login, such as octocat.');
  }
  if (who.kind === 'id') {
    return { login: null, ok: true, targetSessionId: null, targetUserId: who.value };
  }
  if (who.kind === 'email') {
    const email = who.value;
    const placeholder = placeholderId('email', email);
    const user = await findUserForLogin(db, input.user.trim());
    return { login: email, ok: true, targetSessionId: null, targetUserId: user?.id ?? placeholder };
  }
  const login = who.value;
  const placeholder = placeholderId('login', login);
  // GitHub logins are case-insensitive. `_` is escaped because Prisma compiles an
  // insensitive match to ILIKE, where it is a wildcard.
  const user = await db.user.findFirst({
    select: { id: true },
    where: { githubLogin: { equals: login.replaceAll('_', '\\_'), mode: 'insensitive' } },
  });
  return { login, ok: true, targetSessionId: null, targetUserId: user?.id ?? placeholder };
}

/** `[@login] ` or `[email] `, as `grantJustification` writes it. */
const TARGET_PREFIX = /^\[(?:@[^\]\s]+|[^\]\s@]+@[^\]\s]+)\] /;

/**
 * The reason that goes on the record, with the login or email as asked for in front: the
 * requester, who is told of no id before the approval, and the approving admin can both tell who
 * was meant. Erasing an account finds and removes it in this form.
 */
export function grantJustification(login: string | null, reason: string): string {
  const text = reason.trim();
  return login && text ? `[${login.includes('@') ? '' : '@'}${login}] ${text}` : text;
}

/** The request named its target by login or email, so its requester was never told an id. */
export function namesGrantTarget(justification: string): boolean {
  return TARGET_PREFIX.test(justification);
}

/** A request's reason alone, for the person whose data it is about. */
export function grantReason(justification: string): string {
  return justification.replace(TARGET_PREFIX, '');
}
