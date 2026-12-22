import { NextResponse } from 'next/server';
import { z } from 'zod';

import { jsonError, withRouteLogging } from '@/lib/api-logging';
import { issueAuditedHookToken, machineLabelField } from '@/lib/hook-token';
import { logger } from '@/lib/logger';
import { passwordLogin } from '@/lib/password-login';
import { getPrisma } from '@/lib/prisma';
import { getRequestId } from '@/lib/request-context';

const RequestBody = z.object({
  email: z.string().email(),
  machine: machineLabelField,
  password: z.string().min(1).max(1024),
});

// Called by the CLI, so there is no Origin to check. It neither reads nor sets a cookie.
export const POST = withRouteLogging('auth.token', async (request: Request) => {
  const parsed = RequestBody.safeParse(await request.json().catch(() => ({})));
  if (!parsed.success) {
    return jsonError('email and password are required', 400);
  }

  const login = await passwordLogin('auth.token', request, parsed.data);
  if ('response' in login) {
    return login.response;
  }
  const { user } = login;

  let hookToken: string;
  try {
    const db = getPrisma();
    hookToken = await issueAuditedHookToken(
      db,
      request,
      user.id,
      'Password-based hook token issued via CLI',
      parsed.data.machine,
    );
    await db.user.update({ data: { lastSeenAt: new Date() }, where: { id: user.id } });
  } catch (err) {
    logger.error({ err, reqId: getRequestId(), userId: user.id }, 'auth.token.issuance_failed');
    return jsonError('Token issuance failed', 500);
  }

  return NextResponse.json({
    display_name: user.displayName ?? user.email ?? parsed.data.email,
    token: hookToken,
  });
});
