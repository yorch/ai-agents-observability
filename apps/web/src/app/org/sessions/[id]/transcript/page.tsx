import { personLabel } from '@ai-agents-observability/access';
import { agentDisplayName } from '@ai-agents-observability/schemas';
import Link from 'next/link';
import { notFound } from 'next/navigation';
import { ArrowLeftIcon } from '@/components/icons';
import { TranscriptPanel } from '@/components/me/TranscriptPanel';
import { Button, Field, Textarea } from '@/components/ui';
import { MIN_JUSTIFICATION_LENGTH, normalizeJustification } from '@/lib/audit';
import { currentUser, redirectToLogin } from '@/lib/auth';
import { fmtDateTime } from '@/lib/fmt';
import { sessionRef, titleFrom } from '@/lib/page-title';
import { resolveOrgSessionAccess } from '@/lib/roles';
import { pageParams } from '@/lib/route-params';
import { getSession, getSessionOrgContext } from '@/lib/sessions-queries';

export async function generateMetadata({ params }: { params: Promise<{ id: string }> }) {
  return titleFrom(`Transcript ${await sessionRef(params)}`, 'Org');
}

export const dynamic = 'force-dynamic';

type PageParams = { id: string };
type SearchParams = { justification?: string };

export default async function OrgTranscriptPage({
  params,
  searchParams,
}: {
  params: Promise<PageParams>;
  searchParams: Promise<SearchParams>;
}) {
  const { id } = await pageParams(params);
  const user = await currentUser();
  if (!user) {
    return redirectToLogin();
  }

  const ctx = await getSessionOrgContext(id);
  if (!ctx) {
    notFound();
  }

  // org_admin (standing) OR investigator with an active grant (§8.4). viewer_aggregate
  // must never reach an individual transcript.
  const access = await resolveOrgSessionAccess(user, {
    ownerUserId: ctx.ownerUserId,
    sessionId: id,
  });
  if (!access) {
    notFound();
  }

  const session = await getSession(ctx.ownerUserId, id);
  if (!session) {
    notFound();
  }

  const owner = personLabel({ ...ctx, githubLogin: ctx.ownerLogin });
  const labels = { assistant: agentDisplayName(session.agentType), user: owner };

  if (!session.transcriptS3Key) {
    return (
      <TranscriptPanel
        backHref={`/org/sessions/${id}`}
        hasTranscript={false}
        labels={labels}
        sessionId={id}
        subtitle={`${owner} · ${session.repoName ?? 'Unknown repo'} · ${fmtDateTime(session.startedAt)} UTC`}
      />
    );
  }

  const justification = normalizeJustification((await searchParams).justification);
  // A grant-holding investigator is already authorized by the approved, time-boxed
  // grant — no per-view justification. Admins still need the owner's opt-in or a
  // written justification.
  const hasAccess = access === 'grant' || ctx.shareTranscriptsWithOrg || justification !== null;

  // §8.4: the owner has not shared with the org — require a written justification
  // before any content is requested. Submitting reloads with `?justification=…`,
  // and the API route records it on the audit row the owner can see.
  if (!hasAccess) {
    return (
      <div className="space-y-6">
        <div className="flex items-center gap-3">
          <Link
            href={`/org/sessions/${id}`}
            className="inline-flex items-center gap-1 text-sm text-text-2 hover:text-text"
          >
            <ArrowLeftIcon /> Session
          </Link>
        </div>
        <div>
          <h1 className="font-display text-xl font-semibold tracking-tight text-text">
            Request transcript access
          </h1>
          <p className="mt-1 text-sm text-text-2">
            {owner} has not shared transcripts with the org. Viewing this transcript is logged and
            visible to {owner} in their own audit feed.
          </p>
        </div>
        <form method="GET" className="space-y-3 rounded-lg border border-border bg-surface p-4">
          <Field
            label={`Justification (min ${MIN_JUSTIFICATION_LENGTH} characters)`}
            htmlFor="justification"
          >
            <Textarea
              id="justification"
              name="justification"
              required
              minLength={MIN_JUSTIFICATION_LENGTH}
              rows={3}
              placeholder="e.g. security incident #1234 — investigating leaked credential"
            />
          </Field>
          <Button type="submit">View with justification</Button>
        </form>
      </div>
    );
  }

  // The API route is the single audit point for transcript content; thread the
  // justification through so it lands on the audit row.
  const apiUrl = justification
    ? `/api/org/transcripts/${id}?justification=${encodeURIComponent(justification)}`
    : `/api/org/transcripts/${id}`;

  return (
    <TranscriptPanel
      apiUrl={apiUrl}
      backHref={`/org/sessions/${id}`}
      hasTranscript
      labels={labels}
      notice={
        justification ? (
          <p className="mt-2 text-xs text-warn">
            Accessed via justification — this view is recorded in {owner}&apos;s audit feed.
          </p>
        ) : undefined
      }
      sessionId={id}
      subtitle={`${owner} · ${session.repoName ?? 'Unknown repo'} · ${fmtDateTime(session.startedAt)} UTC`}
    />
  );
}
