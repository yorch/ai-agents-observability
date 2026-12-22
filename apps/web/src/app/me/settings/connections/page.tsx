import { listActiveFamilies } from '@ai-agents-observability/oauth';
import { parseScopeString, scopeTier } from '@ai-agents-observability/schemas';

import { ActionForm } from '@/components/ui/ActionForm';
import { Badge } from '@/components/ui/Badge';
import { Card } from '@/components/ui/Card';
import { ConfirmButton } from '@/components/ui/ConfirmButton';
import { EmptyState } from '@/components/ui/EmptyState';
import { currentUser, redirectToLogin } from '@/lib/auth';
import { fmtDateTime } from '@/lib/fmt';
import { groupConnections } from '@/lib/oauth-consent';
import { getPrisma } from '@/lib/prisma';

import { revokeConnectionClient, revokeConnectionFamily } from './actions';

export const metadata = { title: 'Connections · Settings' };

export const dynamic = 'force-dynamic';

export default async function ConnectionsPage() {
  const user = await currentUser();
  if (!user) {
    return redirectToLogin();
  }
  const db = getPrisma();
  const [consents, families] = await Promise.all([
    db.oAuthConsent.findMany({
      select: { clientId: true, grantedAt: true, scope: true },
      where: { revokedAt: null, userId: user.id },
    }),
    listActiveFamilies(db, user.id),
  ]);
  const clientIds = [
    ...new Set([...consents.map((c) => c.clientId), ...families.map((f) => f.clientId)]),
  ];
  const clients = clientIds.length
    ? await db.oAuthClient.findMany({
        select: { clientName: true, id: true },
        where: { id: { in: clientIds } },
      })
    : [];
  const connections = groupConnections(
    consents,
    families,
    new Map(clients.map((c) => [c.id, c.clientName])),
    parseScopeString,
  );

  return (
    <div className="max-w-2xl space-y-6">
      <div>
        <h2 className="font-display text-lg font-semibold text-text">Connected agent clients</h2>
        <p className="mt-0.5 text-sm text-text-2">
          Clients you authorized to use your account over MCP. Revoking takes effect on the
          client&apos;s next request.
        </p>
      </div>

      {connections.length === 0 ? (
        <EmptyState title="No connected clients">
          Nothing is connected. A client you authorize will be listed here.
        </EmptyState>
      ) : (
        connections.map((c) => (
          <Card
            key={c.clientId}
            title={c.clientName}
            hint={c.grantedAt ? `Authorized ${fmtDateTime(c.grantedAt)} UTC` : undefined}
            contentClassName="space-y-4"
          >
            <ul className="flex flex-wrap gap-1.5" aria-label={`Permissions for ${c.clientName}`}>
              {c.scopes.map((s) => (
                <li key={s}>
                  <Badge dot={false} tone={scopeTier(s) === 2 ? 'warn' : 'neutral'}>
                    {s}
                  </Badge>
                </li>
              ))}
            </ul>
            <p className="text-sm text-text-2">
              Last used {c.lastUsedAt ? `${fmtDateTime(c.lastUsedAt)} UTC` : 'never'}
            </p>
            {c.families.length > 0 && (
              <ul className="divide-y divide-border-subtle rounded-md border border-border-subtle">
                {c.families.map((f, i) => (
                  <li
                    key={f.familyId}
                    className="flex flex-wrap items-center justify-between gap-3 px-3 py-2 text-sm"
                  >
                    <span className="text-text-2">
                      Session {i + 1}, signed in {fmtDateTime(f.issuedAt)} UTC
                      {f.lastUsedAt ? `, last used ${fmtDateTime(f.lastUsedAt)} UTC` : ''}
                    </span>
                    <ActionForm action={revokeConnectionFamily} className="flex items-center gap-2">
                      <input type="hidden" name="familyId" value={f.familyId} />
                      <ConfirmButton
                        size="sm"
                        confirmMessage="Sign this session out? The client keeps its permission and can sign in again."
                      >
                        Sign out
                      </ConfirmButton>
                    </ActionForm>
                  </li>
                ))}
              </ul>
            )}
            <ActionForm
              action={revokeConnectionClient}
              className="flex flex-wrap items-center gap-2"
            >
              <input type="hidden" name="clientId" value={c.clientId} />
              <ConfirmButton
                confirmMessage={`Revoke all access for ${c.clientName}? It will need your consent again.`}
              >
                Revoke access
              </ConfirmButton>
            </ActionForm>
          </Card>
        ))
      )}
    </div>
  );
}
