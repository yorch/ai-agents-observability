import { listOwnHookTokens } from '@ai-agents-observability/queries/page-queries/me';
import { type TokenInfo, TokenList } from '@/components/me/TokenList';
import { Card } from '@/components/ui/Card';
import { currentUser, redirectToLogin } from '@/lib/auth';
import '@/lib/queries-config';

export const metadata = { title: 'Tokens · Settings' };

export const dynamic = 'force-dynamic';

export default async function SettingsTokensPage() {
  const user = await currentUser();
  if (!user) {
    return redirectToLogin();
  }

  const now = new Date();
  const active: TokenInfo[] = [];
  const ended: TokenInfo[] = [];
  for (const t of await listOwnHookTokens(user.id)) {
    const usable = !t.revokedAt && (!t.expiresAt || t.expiresAt > now);
    (usable ? active : ended).push({
      createdAt: t.createdAt.toISOString(),
      expiresAt: t.expiresAt?.toISOString() ?? null,
      id: t.id,
      lastUsedAt: t.lastUsedAt?.toISOString() ?? null,
      machineLabel: t.machineLabel,
      revokedAt: t.revokedAt?.toISOString() ?? null,
    });
  }

  return (
    <div className="space-y-8 max-w-lg">
      <div>
        <h2 className="font-display text-lg font-semibold text-text">Hook tokens</h2>
        <p className="mt-0.5 text-sm text-text-2">
          Each <code className="font-mono">aiot login</code> creates one token, named after the
          machine it ran on. Revoking a token stops that machine from sending data.
        </p>
      </div>

      <section className="space-y-3">
        <h3 className="text-sm font-medium text-text-2">Active tokens</h3>
        {active.length > 0 ? (
          <TokenList tokens={active} />
        ) : (
          <Card>
            <p className="text-sm text-text-2">
              No active tokens. Run <code className="font-mono">aiot login</code> in your terminal
              to create one. If you sign in here with email and password, run{' '}
              <code className="font-mono">aiot login --password</code>.
            </p>
          </Card>
        )}
      </section>

      {ended.length > 0 && (
        <section className="space-y-3">
          <h3 className="text-sm font-medium text-text-2">Revoked and expired tokens</h3>
          <TokenList ended tokens={ended} />
        </section>
      )}
    </div>
  );
}
