import { personLabel } from '@ai-agents-observability/access';
import {
  getOwnUserGrant,
  listGrantedSessions,
} from '@ai-agents-observability/queries/page-queries/me';
import { isUuid } from '@ai-agents-observability/schemas';
import Link from 'next/link';
import { notFound } from 'next/navigation';
import { ArrowLeftIcon } from '@/components/icons';
import { SessionsTable } from '@/components/me/SessionsTable';
import { PageHeader } from '@/components/ui';
import { AuditAction, writeAuditLog } from '@/lib/audit';
import { currentUser, redirectToLogin } from '@/lib/auth';
import { fmtDateTime } from '@/lib/fmt';
import { sessionRef, titleFrom } from '@/lib/page-title';
import { parsePageParam } from '@/lib/pagination';
import '@/lib/queries-config';
import { pageParams } from '@/lib/route-params';

export async function generateMetadata({ params }: { params: Promise<{ id: string }> }) {
  return titleFrom(`Granted sessions ${await sessionRef(params)}`, 'My agents');
}

export const dynamic = 'force-dynamic';

/** The sessions a live person-wide grant opens, for its holder only. */
export default async function GrantedSessionsPage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>;
  searchParams: Promise<{ page?: string }>;
}) {
  const { id } = await pageParams(params);
  const user = await currentUser();
  if (!user) {
    return redirectToLogin();
  }
  const grant = isUuid(id) ? await getOwnUserGrant(user.id, id) : null;
  const owner = grant?.parties.owner;
  if (!grant || !owner) {
    notFound();
  }

  void writeAuditLog({
    action: AuditAction.VIEW_SESSION,
    actorUserId: user.id,
    targetUserId: owner.id,
  });

  const page = parsePageParam((await searchParams).page);
  const { sessions, total } = await listGrantedSessions(owner.id, page);

  return (
    <div className="space-y-6">
      <Link
        href="/me/grants"
        className="inline-flex items-center gap-1 text-sm text-text-2 hover:text-text"
      >
        <ArrowLeftIcon /> Shared with me
      </Link>
      <PageHeader
        title={`Sessions of ${personLabel(owner)}`}
        description={`You can open these ${total.toLocaleString()} sessions until ${fmtDateTime(grant.expiresAt)} UTC. ${personLabel(owner)} can see what you open.`}
      />
      <SessionsTable
        basePath="/org/sessions"
        currentPage={page}
        sessions={sessions}
        total={total}
      />
    </div>
  );
}
