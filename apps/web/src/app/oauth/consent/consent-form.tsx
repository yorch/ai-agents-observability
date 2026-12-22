import {
  SCOPE_DESCRIPTIONS,
  SCOPE_TIER,
  SCOPE_TITLES,
  type Scope,
} from '@ai-agents-observability/schemas';

import { Badge } from '@/components/ui/Badge';
import { Button } from '@/components/ui/Button';
import { Card } from '@/components/ui/Card';
import { splitByTier } from '@/lib/oauth-consent';

function ScopeRow({ scope, checked }: { scope: Scope; checked: boolean }) {
  const id = `scope-${scope.replace(/[^a-z]/g, '-')}`;
  return (
    <li className="flex items-start gap-3 py-3">
      <input
        id={id}
        type="checkbox"
        name="scope"
        value={scope}
        defaultChecked={checked}
        className="mt-1 h-4 w-4 accent-accent"
      />
      <label htmlFor={id} className="min-w-0 flex-1 cursor-pointer">
        <span className="block text-sm font-medium text-text">{SCOPE_TITLES[scope]}</span>
        <span className="block text-sm text-text-2">{SCOPE_DESCRIPTIONS[scope]}.</span>
        <span className="block font-mono text-xs text-text-3">{scope}</span>
      </label>
      <Badge tone={SCOPE_TIER[scope] === 2 ? 'warn' : 'neutral'}>
        {SCOPE_TIER[scope] === 2 ? 'Sensitive' : 'Standard'}
      </Badge>
    </li>
  );
}

/**
 * A native form POST (no client JS): the decision route answers 303 to the client's
 * redirect_uri, which a server action's RSC redirect cannot do reliably for
 * `cursor://` or loopback targets. The consent nonce travels in the body only.
 */
export function ConsentForm({
  requestId,
  consentNonce,
  offered,
  prechecked,
  withheld,
}: {
  requestId: string;
  consentNonce: string;
  offered: Scope[];
  prechecked: Scope[];
  withheld: number;
}) {
  const { tier1, tier2 } = splitByTier(offered);
  const ticked = new Set(prechecked);
  return (
    <form method="POST" action="/oauth/consent/decision" className="space-y-5">
      <input type="hidden" name="request" value={requestId} />
      <input type="hidden" name="consent_nonce" value={consentNonce} />

      {offered.length === 0 ? (
        <Card title="Permissions">
          <p className="text-sm text-text-2">
            None of the permissions this client asked for can be used with your role, so none can be
            granted. You can only deny the request.
          </p>
        </Card>
      ) : (
        <>
          {offered.length > 1 && (
            <p className="text-sm text-text-2">
              Tick only what you want this client to do.
              {offered.includes('me:read') && (
                <>
                  {' '}
                  For questions about your own work, &ldquo;{SCOPE_TITLES['me:read']}&rdquo; is
                  enough.
                </>
              )}{' '}
              If it needs more later, connect again and tick more.
            </p>
          )}
          {tier1.length > 0 && (
            <Card
              title="Standard permissions"
              caption="Only permissions you allowed this client before are already ticked."
              flush
            >
              <fieldset>
                <legend className="sr-only">Standard permissions</legend>
                <ul className="divide-y divide-border-subtle px-4">
                  {tier1.map((s) => (
                    <ScopeRow key={s} scope={s} checked={ticked.has(s)} />
                  ))}
                </ul>
              </fieldset>
            </Card>
          )}
          {tier2.length > 0 && (
            <Card
              title="Sensitive permissions"
              caption="Never ticked for you. With any of these the client must connect again after 8 hours, and a change it makes still needs your approval on the web."
              flush
            >
              <fieldset>
                <legend className="sr-only">Sensitive permissions</legend>
                <ul className="divide-y divide-border-subtle px-4">
                  {tier2.map((s) => (
                    <ScopeRow key={s} scope={s} checked={false} />
                  ))}
                </ul>
              </fieldset>
            </Card>
          )}
        </>
      )}

      {withheld > 0 && (
        <p className="text-xs text-text-3">
          {withheld} requested {withheld === 1 ? 'permission is' : 'permissions are'} not available
          to your role and will not be granted.
        </p>
      )}

      <div className="flex flex-wrap items-center gap-3">
        {offered.length > 0 && (
          <Button type="submit" name="decision" value="approve">
            Approve
          </Button>
        )}
        <Button type="submit" name="decision" value="deny" variant="secondary">
          Deny
        </Button>
      </div>
    </form>
  );
}
