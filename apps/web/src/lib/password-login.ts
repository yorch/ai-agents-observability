import { randomUUID } from 'node:crypto';

import { hashPassword, verifyPassword } from '@ai-agents-observability/auth';
import { findUserForLogin, type User } from '@ai-agents-observability/db';
import { NextResponse } from 'next/server';

import { jsonError } from './api-logging';
import { logger } from './logger';
import { beginLoginAttempt, type LoginAttempt } from './login-rate-limit';
import { getPrisma } from './prisma';
import { getRequestId } from './request-context';
import { clientIp } from './request-meta';

// Email and password sign-in, shared by the dashboard route (`/api/auth/password`) and the CLI
// route (`/api/auth/token`). They take the same credentials, so they must not drift: the CLI one
// once had a guard the dashboard one lacked, and it let anyone in as a passwordless user.

// Lazily computed on first request so module load doesn't block the build.
//
// The plaintext is random per process, deliberately. It used to be the literal
// '__sentinel__', which made this hash a KNOWN-plaintext target: any code path
// that compared a submitted password against it would authenticate whoever
// typed that string. One did. A random secret means the timing-equalizer can
// never be a credential, whatever a future caller does with it.
let dummyHashPromise: Promise<string> | null = null;
function getDummyHash(): Promise<string> {
  dummyHashPromise ??= hashPassword(randomUUID() + randomUUID());
  return dummyHashPromise;
}

// Each check holds 64 MiB while scrypt runs, so an unbounded burst is a memory-exhaustion attack.
// libuv runs four at a time anyway.
const MAX_VERIFYING = 4;
const MAX_WAITING = 32;
let verifying = 0;
const waiting: (() => void)[] = [];

/** Runs a password check within the limits above. Null when too many are already waiting. */
async function verifyBounded(password: string, hash: string): Promise<boolean | null> {
  if (verifying >= MAX_VERIFYING) {
    if (waiting.length >= MAX_WAITING) {
      return null;
    }
    // The finishing check hands its slot over, so `verifying` stays as it is.
    await new Promise<void>((resolve) => waiting.push(resolve));
  } else {
    verifying += 1;
  }
  try {
    return await verifyPassword(password, hash);
  } finally {
    const next = waiting.shift();
    if (next) {
      next();
    } else {
      verifying -= 1;
    }
  }
}

function retryLater(error: string, status: number, seconds: number): NextResponse {
  return NextResponse.json({ error }, { headers: { 'Retry-After': String(seconds) }, status });
}

function inTime(seconds: number): string {
  const [n, unit] = seconds < 60 ? [seconds, 'second'] : [Math.ceil(seconds / 60), 'minute'];
  return `in ${n} ${unit}${n === 1 ? '' : 's'}`;
}

/**
 * The signed-in user, or the response that refuses the attempt. Unknown address, wrong password,
 * no password set and deactivated all look the same to the caller.
 */
export async function passwordLogin(
  route: string,
  request: Request,
  credentials: { email: string; password: string },
): Promise<{ response: Response } | { user: User }> {
  const { email, password } = credentials;

  // Before any DB or hashing work.
  const attempt = beginLoginAttempt(clientIp(request.headers), email);
  if ('retryAfter' in attempt) {
    return {
      response: retryLater(
        `Too many login attempts. Try again ${inTime(attempt.retryAfter)}.`,
        429,
        attempt.retryAfter,
      ),
    };
  }
  try {
    return await check(route, attempt, email, password);
  } catch (err) {
    attempt.abandoned();
    throw err;
  } finally {
    attempt.finished();
  }
}

async function check(
  route: string,
  attempt: LoginAttempt,
  email: string,
  password: string,
): Promise<{ response: Response } | { user: User }> {
  const user = await findUserForLogin(getPrisma(), email);

  // Always RUN a comparison, so response time does not reveal which addresses have an account
  // with a password. Merely awaiting the memoized dummy hash equalized nothing: measured, that
  // path answered in ~5ms against ~94ms. An account without a password (GitHub or device flow)
  // is compared against the dummy too, whose random plaintext nobody can know, and is refused
  // below whatever the comparison says.
  const matches = await verifyBounded(password, user?.passwordHash ?? (await getDummyHash()));
  if (matches === null) {
    attempt.abandoned();
    return { response: retryLater('Sign-in is busy. Try again in a moment.', 503, 2) };
  }
  if (!matches || !user?.passwordHash || user.deactivatedAt) {
    // Never log `password` — `email` is an identifier (not a credential) and is
    // needed to spot brute-force / credential-stuffing attempts against a single account.
    logger.warn({ email, reqId: getRequestId() }, `${route}.invalid_credentials`);
    return { response: jsonError('Invalid email or password', 401) };
  }
  attempt.succeeded();
  return { user };
}
