import { createHash, randomBytes, randomUUID } from 'node:crypto';
import type { PrismaClient } from '@ai-agents-observability/db';
import { jwtVerify, SignJWT } from 'jose';

import { getPrivateKey, getPublicKey } from './keys';

// A type satisfied by both PrismaClient and Prisma TransactionClient
type DbClient = Pick<PrismaClient, 'authToken'>;
type SessionTx = Pick<PrismaClient, '$queryRaw' | 'authToken'>;

const ACCESS_TOKEN_TTL_MS = 8 * 60 * 60 * 1000; // 8 hours — a work session
const REFRESH_TOKEN_TTL_DAYS = 90;
const HOOK_TOKEN_TTL_DAYS = 365;
const TOKEN_PREFIX = 'cct_';

const BASE32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

function bytesToBase32(bytes: Uint8Array): string {
  let result = '';
  let buffer = 0;
  let bitsLeft = 0;
  for (const byte of bytes) {
    buffer = (buffer << 8) | byte;
    bitsLeft += 8;
    while (bitsLeft >= 5) {
      bitsLeft -= 5;
      result += BASE32_ALPHABET[(buffer >> bitsLeft) & 0x1f];
    }
  }
  if (bitsLeft > 0) {
    result += BASE32_ALPHABET[(buffer << (5 - bitsLeft)) & 0x1f];
  }
  return result;
}

function generateOpaqueToken(): string {
  // 20 bytes → 32 base32 chars
  const bytes = randomBytes(20);
  return TOKEN_PREFIX + bytesToBase32(new Uint8Array(bytes));
}

export function hashToken(plaintext: string): string {
  return createHash('sha256').update(plaintext).digest('hex');
}

function addDays(date: Date, days: number): Date {
  const result = new Date(date);
  result.setDate(result.getDate() + days);
  return result;
}

// ── Access tokens (JWT) ───────────────────────────────────────────────────────

/** `sessionId` is the id of the refresh token issued with it: see {@link accessTokenUser}. */
export async function issueAccessToken(userId: string, sessionId: string): Promise<string> {
  const privateKey = await getPrivateKey();
  const now = Date.now();
  return new SignJWT({ kind: 'ACCESS', sid: sessionId, sub: userId })
    .setProtectedHeader({ alg: 'EdDSA' })
    .setIssuedAt(Math.floor(now / 1000))
    .setExpirationTime(Math.floor((now + ACCESS_TOKEN_TTL_MS) / 1000))
    .setJti(crypto.randomUUID())
    .sign(privateKey);
}

export type AccessTokenPayload = {
  kind: string;
  /** Null on a token issued before sessions were recorded in it. Those expire within 8 hours. */
  sessionId: string | null;
  userId: string;
};

/** Checks the token itself only. To authenticate a request use {@link accessTokenUser}. */
export async function verifyAccessToken(jwt: string): Promise<AccessTokenPayload> {
  const publicKey = await getPublicKey();
  const { payload } = await jwtVerify(jwt, publicKey, { algorithms: ['EdDSA'] });

  if (payload.kind !== 'ACCESS') {
    throw new Error('Token is not an access token');
  }
  if (typeof payload.sub !== 'string') {
    throw new Error('Token missing sub claim');
  }

  return {
    kind: payload.kind,
    sessionId: typeof payload.sid === 'string' ? payload.sid : null,
    userId: payload.sub,
  };
}

/**
 * The user an access token signs in, or null when it is invalid, expired, or its web session is
 * over. Signing out deletes the session's refresh tokens, spent ones included, while a rotation
 * keeps the spent row for {@link SPENT_TOKEN_RETENTION_DAYS}, far longer than an access token
 * lives. So one lookup by primary key tells a copy taken before a sign-out from a live token.
 */
export async function accessTokenUser(db: DbClient, jwt: string): Promise<string | null> {
  const token = await verifyAccessToken(jwt).catch(() => null);
  if (!token) {
    return null;
  }
  if (token.sessionId) {
    const session = await db.authToken.findFirst({
      select: { id: true },
      where: { id: token.sessionId, kind: 'REFRESH', userId: token.userId },
    });
    if (!session) {
      return null;
    }
  }
  return token.userId;
}

// ── Opaque tokens (refresh / hook) ────────────────────────────────────────────

async function issueOpaqueToken(
  db: DbClient,
  userId: string,
  kind: 'REFRESH' | 'HOOK',
  opts: { id?: string; machineLabel?: string | undefined; ttlDays?: number | undefined } = {},
): Promise<string> {
  const plaintext = generateOpaqueToken();
  const tokenHash = hashToken(plaintext);
  const defaultTtlDays = kind === 'HOOK' ? HOOK_TOKEN_TTL_DAYS : REFRESH_TOKEN_TTL_DAYS;
  const ttlDays = opts.ttlDays ?? defaultTtlDays;
  const expiresAt = addDays(new Date(), ttlDays);

  await db.authToken.create({
    data: {
      ...(opts.id ? { id: opts.id } : {}),
      ...(opts.machineLabel ? { machineLabel: opts.machineLabel } : {}),
      expiresAt,
      kind,
      tokenHash,
      userId,
    },
  });

  return plaintext;
}

/** Starts a web session: the pair of tokens to put in the browser's cookies. */
export async function issueWebSession(
  db: DbClient,
  userId: string,
): Promise<{ access: string; refresh: string }> {
  const id = randomUUID();
  const [access, refresh] = await Promise.all([
    issueAccessToken(userId, id),
    issueOpaqueToken(db, userId, 'REFRESH', { id }),
  ]);
  return { access, refresh };
}

export async function issueHookToken(
  db: DbClient,
  userId: string,
  ttlDays?: number,
  machineLabel?: string,
): Promise<string> {
  return issueOpaqueToken(db, userId, 'HOOK', { machineLabel, ttlDays });
}

export type OpaqueTokenPayload = {
  kind: 'HOOK' | 'REFRESH';
  tokenId: string;
  userId: string;
};

export async function verifyOpaqueToken(
  db: DbClient,
  plaintext: string,
): Promise<OpaqueTokenPayload> {
  if (!plaintext.startsWith(TOKEN_PREFIX)) {
    throw new Error('Invalid token format');
  }

  const tokenHash = hashToken(plaintext);
  const record = await db.authToken.findFirst({ where: { tokenHash } });

  if (!record) {
    throw new Error('Token not found');
  }
  if (record.revokedAt) {
    throw new Error('Token has been revoked');
  }
  if (record.expiresAt && record.expiresAt < new Date()) {
    throw new Error('Token has expired');
  }
  if (record.kind !== 'REFRESH' && record.kind !== 'HOOK') {
    throw new Error('Token has wrong kind');
  }

  return { kind: record.kind, tokenId: record.id, userId: record.userId };
}

export async function revokeToken(db: DbClient, id: string): Promise<void> {
  await db.authToken.update({
    data: { revokedAt: new Date() },
    where: { id },
  });
}

/**
 * Why a refresh was refused.
 * - `invalid`: unknown, expired, signed out, or spent with no sign that anyone else used it. The
 *   session is over, on this browser only.
 * - `race`: spent moments ago, so another request of the same browser is installing its
 *   replacement. Nothing is wrong.
 * - `reused`: spent, and its replacement has been spent too, so two parties hold this session.
 *   Treated as theft.
 */
export type RefreshRefusal = 'invalid' | 'race' | 'reused';

export class RefreshTokenError extends Error {
  override readonly name = 'RefreshTokenError';
  readonly reason: RefreshRefusal;

  constructor(reason: RefreshRefusal, message: string) {
    super(message);
    this.reason = reason;
  }
}

/** A spent token presented within this window lost a race rather than being replayed. */
const ROTATION_RACE_WINDOW_MS = 60 * 1000;
/** Spent tokens are kept this long so that a replay is recognised, then pruned. */
const SPENT_TOKEN_RETENTION_DAYS = 30;

/**
 * Serializes rotation and sign-out for one user. Without it a sign-out misses the token that a
 * concurrent rotation has not committed yet, and leaves it alive. Take it before any token row.
 */
async function lockWebSessions(tx: SessionTx, userId: string): Promise<void> {
  await tx.$queryRaw`SELECT id FROM users WHERE id = ${userId}::uuid FOR NO KEY UPDATE`;
}

async function deleteWebSessions(tx: SessionTx, userId: string): Promise<void> {
  await tx.authToken.deleteMany({ where: { kind: 'REFRESH', userId } });
}

/**
 * Ends every web session of a user. The rows are deleted, not marked revoked: `revokedAt` on a
 * REFRESH row means "spent by rotation", and that is what lets a replay be told apart from a
 * browser that was simply signed out elsewhere. HOOK tokens (CLI telemetry) are never touched.
 */
export async function endWebSessions(prisma: PrismaClient, userId: string): Promise<void> {
  await prisma.$transaction(async (tx) => {
    await lockWebSessions(tx, userId);
    await deleteWebSessions(tx, userId);
  });
}

/**
 * The row id of the token that replaces `spentId`. Deriving it links a spent token to its
 * replacement without a column for it. Tokens spent before this was introduced have no such row.
 */
function successorId(spentId: string): string {
  const h = createHash('sha256').update(`refresh-successor:${spentId}`).digest('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20, 32)}`;
}

/** The user a still-valid refresh token belongs to, or null. */
export async function refreshTokenUser(
  db: DbClient,
  refreshPlaintext: string,
): Promise<string | null> {
  const token = await verifyOpaqueToken(db, refreshPlaintext).catch(() => null);
  return token?.kind === 'REFRESH' ? token.userId : null;
}

/**
 * Exchanges a refresh token for a new access and refresh pair. Each token works once. What a spent
 * one means, once {@link ROTATION_RACE_WINDOW_MS} has passed, depends on its replacement:
 * - spent as well: somebody received it, and it is not whoever is still presenting the old one.
 *   That is theft, so all of the user's web sessions end.
 * - never used: usually the response that carried it was lost. A thief may hold it, so it ends
 *   too, but the user's other browsers stay signed in.
 * - unknown: the token was spent or signed out by an older version. Only it is refused.
 *
 * Refusals are {@link RefreshTokenError}; any other error means the check itself failed and says
 * nothing about the session.
 */
export async function rotateRefreshToken(
  prisma: PrismaClient,
  refreshPlaintext: string,
): Promise<{ access: string; refresh: string }> {
  // A refusal is returned rather than thrown inside the transaction: ending the sessions of a
  // reused token must commit.
  const result = await prisma.$transaction(async (tx) => {
    const where = { tokenHash: hashToken(refreshPlaintext) };
    const owner = await tx.authToken.findFirst({ where });
    if (owner) {
      await lockWebSessions(tx, owner.userId);
    }
    // Read again under the lock: a sign-out or another rotation may have just finished.
    const record = owner && (await tx.authToken.findFirst({ where }));
    const now = new Date();
    // Only refresh tokens may be rotated into a web session. Without the kind check a leaked
    // `hook` token could be exchanged for dashboard access tokens (privilege crossing).
    if (!record || (record.expiresAt && record.expiresAt < now)) {
      return new RefreshTokenError('invalid', 'Refresh token not found or expired');
    }
    if (record.kind !== 'REFRESH') {
      return new RefreshTokenError('invalid', 'Token is not a refresh token');
    }
    const { userId } = record;

    if (record.revokedAt) {
      if (now.getTime() - record.revokedAt.getTime() < ROTATION_RACE_WINDOW_MS) {
        return new RefreshTokenError('race', 'Refresh token already rotated');
      }
      const successor = await tx.authToken.findFirst({ where: { id: successorId(record.id) } });
      if (!successor?.revokedAt) {
        await tx.authToken.deleteMany({
          where: { id: { in: [record.id, successorId(record.id)] } },
        });
        return new RefreshTokenError('invalid', 'Refresh token was already spent');
      }
      await deleteWebSessions(tx, userId);
      return new RefreshTokenError('reused', `Spent refresh token reused (user ${userId})`);
    }

    const { count } = await tx.authToken.updateMany({
      data: { revokedAt: now },
      where: { id: record.id, revokedAt: null },
    });
    if (count === 0) {
      return new RefreshTokenError('race', 'Refresh token already rotated');
    }

    // Every page load rotates, so the user's dead rows are pruned here.
    await tx.authToken.deleteMany({
      where: {
        kind: 'REFRESH',
        OR: [
          { expiresAt: { lt: now } },
          { revokedAt: { lt: addDays(now, -SPENT_TOKEN_RETENTION_DAYS) } },
        ],
        userId,
      },
    });

    const id = successorId(record.id);
    const [refresh, access] = await Promise.all([
      issueOpaqueToken(tx, userId, 'REFRESH', { id }),
      issueAccessToken(userId, id),
    ]);
    return { access, refresh };
  });
  if (result instanceof RefreshTokenError) {
    throw result;
  }
  return result;
}
