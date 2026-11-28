import { type AlertTargetType, validateAlertTarget } from '@ai-agents-observability/actions';

// Send-time SSRF recheck for alert sinks (M11). The target was validated when the
// channel was saved, but a hostname can be re-pointed at an internal address
// afterwards (DNS rebinding) and legacy rows predate the validator, so every
// delivery re-resolves and re-validates immediately before the POST.
//
// Residual risk, accepted: fetch() resolves the name again itself, so a resolver
// that answers differently between our check and its connect can still win a
// race. Redirects are never followed (a 3xx is a failure), which removes the
// easy variant; pinning the connect to the checked IP needs a custom dispatcher.

export const ALERT_POST_TIMEOUT_MS = 5000;

export type SendGuardOptions = {
  /** Dev override, wired from config by the caller. Never default this on. */
  allowInsecureDev?: boolean;
  /** Injectable for tests. */
  fetchImpl?: typeof fetch;
  /** Injectable for tests: resolve ALL addresses for a host. */
  resolve?: (hostname: string) => Promise<string[]>;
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
    throw new Error(`${label} channel: refusing to send, target not allowed (${verdict.reason})`);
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
