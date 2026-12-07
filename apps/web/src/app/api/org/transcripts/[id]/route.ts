import { decideOrgTranscriptContent } from '@ai-agents-observability/access';
import type { NextRequest } from 'next/server';
import { NextResponse } from 'next/server';

import { withRouteLogging } from '@/lib/api-logging';
import { writeAuditLog } from '@/lib/audit';
import { currentUser } from '@/lib/auth';
import { logger } from '@/lib/logger';
import { getRequestId } from '@/lib/request-context';
import { resolveOrgSessionAccess } from '@/lib/roles';
import { getS3Client, streamTranscript } from '@/lib/s3';
import { getSessionOrgContext } from '@/lib/sessions-queries';

export const dynamic = 'force-dynamic';

export const GET = withRouteLogging(
  'org.transcripts',
  async (req: NextRequest, { params }: { params: Promise<{ id: string }> }) => {
    const { id } = await params;

    const user = await currentUser();
    if (!user) {
      return new NextResponse('Unauthorized', { status: 401 });
    }

    const ctx = await getSessionOrgContext(id);
    if (!ctx) {
      return new NextResponse('Not found', { status: 404 });
    }

    // Either org_admin standing access OR a non-admin (investigator) with an active,
    // scope-covering grant (§8.4). viewer_aggregate / no-grant callers get 403.
    const access = await resolveOrgSessionAccess(user, {
      ownerUserId: ctx.ownerUserId,
      sessionId: id,
    });
    if (!access) {
      return new NextResponse('Forbidden', { status: 403 });
    }

    // Admin path: content requires the owner's opt-in OR a §8.4 justification. Grant
    // path: the approved, time-boxed grant is itself the authorization, so no extra
    // per-view justification is needed. This route is the single audit point for
    // transcript content, so a direct hit cannot bypass the log. The rule and the
    // audit row it implies come from the shared decision.
    const content = decideOrgTranscriptContent(access, {
      actorUserId: user.id,
      ownerSharesTranscriptsWithOrg: ctx.shareTranscriptsWithOrg,
      ownerUserId: ctx.ownerUserId,
      rawJustification: req.nextUrl.searchParams.get('justification'),
      sessionId: id,
    });
    if (!content.ok) {
      return new NextResponse('Not found', { status: 404 });
    }

    if (!ctx.transcriptS3Key) {
      return new NextResponse('Not found', { status: 404 });
    }

    // Audit the privileged read before streaming any content back (§8.3). When an
    // admin reads a not-shared transcript, the justification is recorded loudly on
    // the row (§8.4); grant-based reads are tied to the approved grant instead.
    // Privileged transcript access must fail-closed: if the audit row cannot be
    // persisted, deny the read rather than serving content with no audit trail.
    for (const intent of content.audit) {
      if (!(await writeAuditLog(intent))) {
        return new NextResponse('Audit log unavailable — access denied', { status: 503 });
      }
    }

    try {
      const stream = await streamTranscript(getS3Client(), ctx.transcriptS3Key);
      return new NextResponse(stream, {
        headers: { 'Content-Type': 'application/x-ndjson' },
      });
    } catch (err) {
      logger.error({ err, reqId: getRequestId(), sessionId: id }, 'org.transcripts.stream_failed');
      const message = err instanceof Error ? err.message : 'S3 error';
      return new NextResponse(message, { status: 500 });
    }
  },
);
