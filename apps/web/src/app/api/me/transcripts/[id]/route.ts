import { isUuid } from '@ai-agents-observability/schemas';
import type { NextRequest } from 'next/server';
import { NextResponse } from 'next/server';
import { withRouteLogging } from '@/lib/api-logging';
import { currentUser } from '@/lib/auth';
import { getAllRunsPrisma } from '@/lib/prisma';
import { transcriptResponse } from '@/lib/transcript-response';

export const dynamic = 'force-dynamic';

export const GET = withRouteLogging(
  'me.transcripts',
  async (_req: NextRequest, { params }: { params: Promise<{ id: string }> }) => {
    const user = await currentUser();
    if (!user) {
      return new NextResponse('Unauthorized', { status: 401 });
    }

    const { id } = await params;
    if (!isUuid(id)) {
      return new NextResponse('Not found', { status: 404 });
    }

    // run-kind-exempt: one session by id, for its owner. A developer opening
    // their own CI session's transcript must get it, not a 404.
    const session = await getAllRunsPrisma(
      'own transcript, scoped to one session id',
    ).session.findFirst({
      select: { transcriptS3Key: true },
      where: { sessionId: id, userId: user.id },
    });
    if (!session?.transcriptS3Key) {
      return new NextResponse('Not found', { status: 404 });
    }

    return transcriptResponse('me.transcripts', id, session.transcriptS3Key);
  },
);
