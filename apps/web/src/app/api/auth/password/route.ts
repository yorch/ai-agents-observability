import { issueAccessToken, issueRefreshToken } from '@ai-agents-observability/auth';
import { NextResponse } from 'next/server';
import { z } from 'zod';

import { jsonError, withRouteLogging } from '@/lib/api-logging';
import { ensureVisibilityPolicy } from '@/lib/ensure-visibility-policy';
import { passwordLogin } from '@/lib/password-login';
import { getPrisma } from '@/lib/prisma';
import { refuseCrossSite } from '@/lib/same-origin';
import { sanitizeNext, setAuthCookies } from '@/lib/session-cookie';

const RequestBody = z.object({
  email: z.string().email(),
  next: z.string().optional(),
  password: z.string().min(1).max(1024),
});

export const POST = withRouteLogging('auth.password', async (request: Request) => {
  // Otherwise another site can sign a visitor in to an account of its choosing.
  const refused = refuseCrossSite(request, { json: true });
  if (refused) {
    return refused;
  }
  const parsed = RequestBody.safeParse(await request.json().catch(() => ({})));
  if (!parsed.success) {
    return jsonError('email and password are required', 400);
  }

  const login = await passwordLogin('auth.password', request, parsed.data);
  if ('response' in login) {
    return login.response;
  }
  const { user } = login;

  const db = getPrisma();
  const [, , access, refresh] = await Promise.all([
    ensureVisibilityPolicy(db, user.id),
    db.user.update({ data: { lastSeenAt: new Date() }, where: { id: user.id } }),
    issueAccessToken(user.id),
    issueRefreshToken(db, user.id),
  ]);

  await setAuthCookies(access, refresh);

  const redirectTo = sanitizeNext(parsed.data.next) ?? '/me';
  return NextResponse.json({ redirect: redirectTo });
});
