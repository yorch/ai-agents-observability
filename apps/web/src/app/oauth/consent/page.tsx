import { getPendingRequest } from '@ai-agents-observability/oauth';
import { notFound } from 'next/navigation';

import { Badge } from '@/components/ui/Badge';
import { Card } from '@/components/ui/Card';
import { EmptyState } from '@/components/ui/EmptyState';
import { PageHeader } from '@/components/ui/PageHeader';
import { currentUser, redirectToLogin } from '@/lib/auth';
import { getConfig } from '@/lib/config';
import {
  CONSENT_ERRORS,
  describeRedirect,
  displayClientName,
  isRequestId,
  parseConsentError,
  prepareConsent,
} from '@/lib/oauth-consent';
import { getPrisma } from '@/lib/prisma';

import { ConsentForm } from './consent-form';

export const metadata = { title: 'Connect an app' };

export const dynamic = 'force-dynamic';

type Props = { searchParams: Promise<{ request?: string | string[]; error?: string | string[] }> };

export default async function ConsentPage({ searchParams }: Props) {
  const { mcpPublicUrl } = getConfig();
  if (!mcpPublicUrl) {
    notFound();
  }
  // Unauthenticated: back through /login, keeping this URL as a sanitised `next`.
  const user = await currentUser();
  if (!user) {
    return redirectToLogin();
  }

  const params = await searchParams;
  const requestParam = typeof params.request === 'string' ? params.request : undefined;
  const errorCode = parseConsentError(typeof params.error === 'string' ? params.error : undefined);

  const db = getPrisma();
  const pending = isRequestId(requestParam) ? await getPendingRequest(db, requestParam) : null;
  const view = await prepareConsent(db, user, pending);

  if (view.kind === 'unavailable') {
    return (
      <div className="mx-auto max-w-xl">
        <EmptyState title="This authorization request is no longer valid">
          It has expired or was already used. Return to your agent and start the connection again.
        </EmptyState>
      </div>
    );
  }

  const { request, offered, prechecked, remembered, withheld } = view;
  const destination = describeRedirect(request.redirectUri);
  const identity = user.displayName ?? user.githubLogin ?? user.email ?? 'your account';

  return (
    <div className="mx-auto max-w-xl space-y-5">
      <PageHeader
        breadcrumb="Authorize"
        title="Connect an agent client"
        description={`Signed in as ${identity}.`}
      />
      <Card
        title="Client"
        caption="Anyone can register a client name. It has not been verified."
        contentClassName="space-y-2 text-sm"
      >
        <p className="flex flex-wrap items-center gap-2">
          <span className="font-medium text-text">{displayClientName(request.clientName)}</span>
          <Badge tone="warn">Unverified</Badge>
        </p>
        <p className="text-text-2">
          After you decide, your browser is sent to{' '}
          <span className="break-all font-mono text-text">{destination.value}</span>, which is{' '}
          {destination.kindLabel}.
        </p>
        <p className="text-text-3">
          Client id <span className="font-mono">{request.clientId.slice(0, 8)}</span>
          {remembered.length > 0 &&
            ' · you approved this client at this address before. Nothing is approved until you click Approve.'}
        </p>
      </Card>
      {errorCode && (
        <p
          role="alert"
          className="rounded-md border border-crit-line bg-crit-soft px-3 py-2 text-sm text-crit"
        >
          {CONSENT_ERRORS[errorCode]}
        </p>
      )}
      <ConsentForm
        requestId={request.id}
        consentNonce={request.consentNonce}
        offered={offered}
        prechecked={prechecked}
        withheld={withheld}
      />
    </div>
  );
}
