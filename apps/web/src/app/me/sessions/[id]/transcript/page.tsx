import { agentDisplayName } from '@ai-agents-observability/schemas';
import { notFound } from 'next/navigation';
import { TranscriptPanel } from '@/components/me/TranscriptPanel';
import { currentUser, redirectToLogin } from '@/lib/auth';
import { fmtDateTime } from '@/lib/fmt';
import { sessionRef, titleFrom } from '@/lib/page-title';
import { pageParams } from '@/lib/route-params';
import { getSession } from '@/lib/sessions-queries';

export async function generateMetadata({ params }: { params: Promise<{ id: string }> }) {
  return titleFrom(`Transcript ${await sessionRef(params)}`, 'My agents');
}

export const dynamic = 'force-dynamic';

type PageParams = { id: string };

export default async function TranscriptPage({ params }: { params: Promise<PageParams> }) {
  const user = await currentUser();
  if (!user) {
    return redirectToLogin();
  }

  const { id } = await pageParams(params);
  const session = await getSession(user.id, id);
  if (!session) {
    notFound();
  }

  return (
    <TranscriptPanel
      backHref={`/me/sessions/${id}`}
      hasTranscript={Boolean(session.transcriptS3Key)}
      labels={{ assistant: agentDisplayName(session.agentType), user: 'You' }}
      sessionId={id}
      subtitle={`${session.repoName ?? 'Unknown repo'} · ${fmtDateTime(session.startedAt)} UTC`}
    />
  );
}
