import type { DevicePollResult, ExternalIdentity } from '@ai-agents-observability/auth';
import { pollDeviceFlow } from '@ai-agents-observability/auth';
import { NextResponse } from 'next/server';
import { z } from 'zod';

import { jsonError, withRouteLogging } from '@/lib/api-logging';
import { getProvider } from '@/lib/auth-provider';
import { getConfig } from '@/lib/config';
import { ensureVisibilityPolicy } from '@/lib/ensure-visibility-policy';
import { type GitHubSignIn, signInGitHubUser } from '@/lib/github-sign-in';
import { issueAuditedHookToken, machineLabelField } from '@/lib/hook-token';
import { logger } from '@/lib/logger';
import { OAUTH_ERROR_MESSAGES } from '@/lib/oauth-errors';
import { getPrisma } from '@/lib/prisma';
import { getRequestId } from '@/lib/request-context';

// GitHub's device codes are 40 characters. The bound matters because the code is a key in
// the map below before anything has validated it: with no maximum, an unauthenticated
// caller could park arbitrarily large strings in this process for 15 minutes each.
const MAX_DEVICE_CODE_LENGTH = 128;
const PollBody = z.object({
  device_code: z.string().min(1).max(MAX_DEVICE_CODE_LENGTH),
  machine: machineLabelField,
});

// GitHub device codes expire after ~15 minutes
const DEVICE_CODE_TTL_MS = 15 * 60 * 1_000;
const MIN_INTERVAL_MS = 5_000;

// Best-effort in-process rate limit. In multi-instance deployments each instance
// has its own map, so this only prevents rapid polling within a single instance.
const pollTimestamps = new Map<string, number>();
// A real cap on that map, like MAX_TRACKED in login-rate-limit.ts. Dropping the oldest
// entry only costs that code its 5-second spacing; GitHub enforces its own interval.
const MAX_TRACKED_CODES = 10_000;

function evictStale(): void {
  const cutoff = Date.now() - DEVICE_CODE_TTL_MS;
  for (const [key, ts] of pollTimestamps) {
    if (ts < cutoff) {
      pollTimestamps.delete(key);
    }
  }
}

export const POST = withRouteLogging('auth.device.poll', async (request: Request) => {
  const body = PollBody.safeParse(await request.json().catch(() => ({})));
  if (!body.success) {
    return jsonError('Invalid request', 400);
  }

  const { device_code } = body.data;

  evictStale();
  const last = pollTimestamps.get(device_code) ?? 0;
  if (Date.now() - last < MIN_INTERVAL_MS) {
    return NextResponse.json({ status: 'pending' });
  }
  // Re-inserted, so the map stays in last-poll order and its first key is the oldest.
  pollTimestamps.delete(device_code);
  while (pollTimestamps.size >= MAX_TRACKED_CODES) {
    const oldest = pollTimestamps.keys().next().value;
    if (oldest === undefined) {
      break;
    }
    pollTimestamps.delete(oldest);
  }
  pollTimestamps.set(device_code, Date.now());

  const { githubOAuthClientId: clientId, githubOAuthClientSecret: clientSecret } = getConfig();
  if (!clientId || !clientSecret) {
    return jsonError('OAuth not configured', 503);
  }

  let pollResult: DevicePollResult;
  try {
    pollResult = await pollDeviceFlow(clientId, clientSecret, device_code);
  } catch (err) {
    logger.error({ err, reqId: getRequestId() }, 'auth.device.poll_failed');
    return jsonError('Poll failed', 502);
  }

  if (pollResult.status === 'pending') {
    // Relay GitHub's slow_down so the CLI widens its polling interval.
    return NextResponse.json(
      pollResult.slowDown
        ? { interval: pollResult.interval, slow_down: true, status: 'pending' }
        : { status: 'pending' },
    );
  }

  const provider = getProvider();
  let identity: ExternalIdentity;
  try {
    identity = await provider.identityFromToken(pollResult.access_token);
  } catch (err) {
    logger.error({ err, reqId: getRequestId() }, 'auth.device.fetch_github_user_failed');
    return jsonError('Failed to fetch GitHub user', 502);
  }

  // Single-org enforcement (opt-in). Without this gate, anyone with a GitHub
  // account who completes the device flow can mint a 365-day hook token and
  // start ingesting. When GITHUB_ALLOWED_ORG is set, require membership first.
  const { githubAllowedOrg: allowedOrg } = getConfig();
  if (allowedOrg) {
    try {
      if (!(await provider.isOrgMember(identity, allowedOrg))) {
        logger.warn(
          { githubLogin: identity.raw.login, reqId: getRequestId() },
          'auth.device.not_org_member',
        );
        return jsonError('Not a member of the authorized organization', 403);
      }
    } catch (err) {
      logger.error({ err, reqId: getRequestId() }, 'auth.device.org_membership_check_failed');
      return jsonError('Failed to verify organization membership', 502);
    }
  }

  let user: GitHubSignIn;
  let hookToken: string;
  try {
    const db = getPrisma();
    user = await signInGitHubUser(db, identity);
    if (!user.ok) {
      logger.warn({ reqId: getRequestId(), userId: user.userId }, `auth.device.${user.reason}`);
      return jsonError(OAUTH_ERROR_MESSAGES[user.reason], 403);
    }

    await ensureVisibilityPolicy(db, user.userId);
    hookToken = await issueAuditedHookToken(
      db,
      request,
      user.userId,
      'Device-code hook token issued',
      body.data.machine,
    );
  } catch (err) {
    logger.error({ err, reqId: getRequestId() }, 'auth.device.token_issuance_failed');
    return jsonError('Token issuance failed', 500);
  }

  pollTimestamps.delete(device_code);
  return NextResponse.json({
    github_login: user.githubLogin,
    hook_token: hookToken,
    status: 'authorized',
  });
});
