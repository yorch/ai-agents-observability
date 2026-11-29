import { type AlertTargetType, validateAlertTarget } from '@ai-agents-observability/actions';

// Send-time SSRF recheck for alert sinks (M11). The target was validated when the
// channel was saved, but a hostname can be re-pointed at an internal address
// afterwards (DNS rebinding) and legacy rows predate the validator, so every
// delivery re-resolves and re-validates immediately before the POST.
//
// RESIDUAL RISK (F5, documented, not fixed): fetch() resolves the name again
// itself, so a TTL-0 rebinding resolver that answers differently between our
// check and its connect can still win a race. Pinning the connect to
// `verdict.addresses` needs a custom undici dispatcher / `lookup`, and Bun's
// fetch (the runtime here, `Bun.serve`) does not honour `dispatcher`, and
// offers no per-request `lookup`; the alternative (a hand-rolled node:tls
// HTTP/1.1 client with SNI = hostname) was judged riskier than the race.
// Mitigations in place: https on port 443 only, Slack pinned to hooks.slack.com,
// every resolved address must be public at send time, redirects are never
// followed (a 3xx is a failure), the body is fixed JSON, and no response body is
// ever returned to the caller. What remains is a blind fixed-body POST to an
// internal :443 whose status code lands in the delivery log. Revisit if Bun
// ships a connect-time lookup hook.
//
// Failure text is deliberately generic: resolved internal addresses are logged
// (`detail`), never thrown, because the thrown message reaches the admin-readable
// delivery log and would make it an internal-DNS oracle.

export const ALERT_POST_TIMEOUT_MS = 5000;

export type SendGuardOptions = {
  /** Dev override, wired from config by the caller. Never default this on. */
  allowInsecureDev?: boolean;
  /** Injectable for tests. */
  fetchImpl?: typeof fetch;
  /** Injectable for tests: resolve ALL addresses for a host. */
  resolve?: (hostname: string) => Promise<string[]>;
  /** Operator-only refusal detail (resolved addresses). Wire to the logger; never to the delivery log. */
  onRefused?: (detail: string) => void;
  timeoutMs?: number;
};

export async function guardedPost(
  type: Exclude<AlertTargetType, 'email'>,
  label: string,
  url: string,
  body: unknown,
  opts: SendGuardOptions = {},
): Promise<void> {
  const verdict = await validateAlertTarget(type, url, {
    ...(opts.allowInsecureDev !== undefined ? { allowInsecureDev: opts.allowInsecureDev } : {}),
    ...(opts.resolve ? { resolve: opts.resolve } : {}),
  });
  if (!verdict.ok) {
    if (verdict.detail) {
      opts.onRefused?.(verdict.detail);
    }
    throw new Error(`${label} channel: refusing to send, target not allowed`);
  }
  const doFetch = opts.fetchImpl ?? fetch;
  const res = await doFetch(verdict.value, {
    body: JSON.stringify(body),
    headers: { 'content-type': 'application/json' },
    method: 'POST',
    redirect: 'manual',
    signal: AbortSignal.timeout(opts.timeoutMs ?? ALERT_POST_TIMEOUT_MS),
  });
  if (res.status >= 300 && res.status < 400) {
    throw new Error(`${label} POST was redirected (${res.status}); redirects are not followed`);
  }
  if (!res.ok) {
    throw new Error(`${label} POST failed: ${res.status}`);
  }
}
