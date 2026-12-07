import { decideMemberTranscriptAccess, resolveTeamAccess } from '@ai-agents-observability/access';
import type { NextRequest } from 'next/server';
import { NextResponse } from 'next/server';

import { withRouteLogging } from '@/lib/api-logging';
import { AuditAction, writeAuditLog } from '@/lib/audit';
import { currentUser } from '@/lib/auth';
import { logger } from '@/lib/logger';
import { getAllRunsPrisma } from '@/lib/prisma';
import { getRequestId } from '@/lib/request-context';
import { getS3Client, streamTranscript } from '@/lib/s3';
import { getMemberForTeam } from '@/lib/team-queries';

export const dynamic = 'force-dynamic';

export const GET = withRouteLogging(
  'team.member.transcripts',
  async (
    _req: NextRequest,
    { params }: { params: Promise<{ id: string; login: string; slug: string }> },
  ) => {
    const { id, login, slug } = await params;

    const user = await currentUser();
    if (!user) {
      return new NextResponse('Unauthorized', { status: 401 });
    }

    // run-kind-exempt: a cross-user transcript fetch already scoped to one
    // session id and gated by grant + audit. Filtering by run kind here would
    // 404 a session the grant explicitly covers.
    const prisma = getAllRunsPrisma('grant-scoped transcript for one session id');

    // The access rule is the shared one (`lead_strict`: active LEAD/MAINTAINER of
    // THIS team, no ORG_ADMIN bypass; then the viewed member's own
    // `shareTranscriptsWithTeam` opt-in). It does not say why it refused, so a
    // refusal here re-reads the team to keep this route's 404 (no such team) vs
    // 403 (not a lead) split.
    const teamDecision = await resolveTeamAccess(
      prisma,
      { orgRole: user.orgRole, userId: user.id },
      slug,
      'lead_strict',
    );
    if (!teamDecision.ok) {
      const exists = await prisma.team.findUnique({
        select: { id: true },
        where: { githubSlug: slug },
      });
      return new NextResponse(exists ? 'Forbidden' : 'Not found', { status: exists ? 403 : 404 });
    }

    const member = await getMemberForTeam(teamDecision.value.teamId, login);
    const decided = decideMemberTranscriptAccess(
      teamDecision,
      member ? { canViewTranscripts: member.canViewTranscripts } : null,
    );
    if (!decided.ok || !member) {
      return new NextResponse('Not found', { status: 404 });
    }

    const session = await prisma.session.findFirst({
      select: { transcriptS3Key: true },
      where: { sessionId: id, userId: member.userId },
    });
    if (!session?.transcriptS3Key) {
      return new NextResponse('Not found', { status: 404 });
    }

    // Audit the privileged cross-user transcript read before streaming any
    // content. Fail-closed: if the audit row cannot be persisted, refuse the
    // request rather than serving a transcript with no audit trail.
    const auditOk = await writeAuditLog({
      action: AuditAction.VIEW_TRANSCRIPT,
      actorUserId: user.id,
      targetSessionId: id,
      targetUserId: member.userId,
    });
    if (!auditOk) {
      return new NextResponse('Audit log unavailable', { status: 503 });
    }

    try {
      const stream = await streamTranscript(getS3Client(), session.transcriptS3Key);
      return new NextResponse(stream, {
        headers: { 'Content-Type': 'application/x-ndjson' },
      });
    } catch (err) {
      logger.error(
        { err, reqId: getRequestId(), sessionId: id },
        'team.member.transcripts.stream_failed',
      );
      const message = err instanceof Error ? err.message : 'S3 error';
      return new NextResponse(message, { status: 500 });
    }
  },
);
