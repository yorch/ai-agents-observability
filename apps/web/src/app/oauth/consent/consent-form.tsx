import { SCOPE_DESCRIPTIONS, SCOPE_TIER, type Scope } from '@ai-agents-observability/schemas';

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
        <span className="block font-mono text-xs text-text">{scope}</span>
        <span className="block text-sm text-text-2">{SCOPE_DESCRIPTIONS[scope]}</span>
      </label>
      <Badge tone={SCOPE_TIER[scope] === 2 ? 'warn' : 'neutral'}>
        {SCOPE_TIER[scope] === 2 ? 'Step-up' : 'Standard'}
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
          {tier1.length > 0 && (
            <Card
              title="Standard permissions"
              caption="Tick what this client may do. Only permissions you allowed it before are already ticked."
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
              title="Step-up permissions"
              caption="Sensitive. Never remembered: you are asked every time, and any change they make still needs your approval on the web."
              flush
            >
              <fieldset>
                <legend className="sr-only">Step-up permissions</legend>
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
