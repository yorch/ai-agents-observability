import {
  type AlertTargetType,
  type PinnedAlertTarget,
  pinAlertTargets,
  validateAlertTarget,
} from '@ai-agents-observability/actions';

// Send-time SSRF recheck for alert sinks (M11). The target was validated when the
// channel was saved, but a hostname can be re-pointed at an internal address
// afterwards (DNS rebinding) and legacy rows predate the validator, so every
// delivery re-resolves and re-validates immediately before the POST.
//
// CONNECT-TIME PINNING (P16-005). validateAlertTarget resolves the host; we then
// connect to one of THOSE addresses as an IP literal (`pinAlertTargets`), with
// the original `Host` header and `tls.serverName`, so the runtime never does a
// second lookup that a TTL-0 resolver could answer differently. Bun's fetch
// honours both (verified empirically; see docs/deploy/mcp.md, "Alert webhook delivery").
// Certificate verification still runs against the hostname via serverName.
//
// RESIDUAL RISK: (1) an HTTPS_PROXY in the environment makes the proxy, not us,
// the connecting party (it receives the literal, so it cannot be rebound by DNS,
// but its own egress rules apply); (2) an attacker who controls a name's DNS can
// still choose WHICH public address is pinned, which is not an SSRF; (3) the
// first lookup and the pin are the same answer, so no race remains inside this
// process. Redirects are never followed (a 3xx is a failure), the body is fixed
// JSON and no response body is returned to the caller.
//
// NO DOUBLE POST. Falling back to the next address is only safe when the request
// provably never left: a TCP connect failure (refused, unreachable) or a TLS
// handshake/certificate failure (the body is written only after the handshake). Any
// other failure (reset, closed socket, timeout, abort) may have happened after the
// body was written, so the receiver may already have processed it: it is thrown, not
// retried against another address. See `failedBeforeSend`.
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
  const targets = pinAlertTargets(verdict.value, verdict.addresses, {
    ...(opts.allowInsecureDev !== undefined ? { allowInsecureDev: opts.allowInsecureDev } : {}),
  });
  if (targets.length === 0) {
    throw new Error(`${label} channel: refusing to send, target not allowed`);
  }
  const payload = JSON.stringify(body);
  let lastErr: unknown;
  for (const target of targets) {
    let res: Response;
    try {
      res = await postPinned(doFetch, target, payload, opts.timeoutMs ?? ALERT_POST_TIMEOUT_MS);
    } catch (err) {
      // Next address only when the request provably never left (connect or TLS
      // handshake failure). Anything else may have delivered the body: throw.
      lastErr = err;
      if (!failedBeforeSend(err)) {
        throw err;
      }
      continue;
    }
    if (res.status >= 300 && res.status < 400) {
      throw new Error(`${label} POST was redirected (${res.status}); redirects are not followed`);
    }
    if (!res.ok) {
      throw new Error(`${label} POST failed: ${res.status}`);
    }
    return;
  }
  throw lastErr instanceof Error ? lastErr : new Error(`${label} POST failed to connect`);
}

// Error codes that prove no request bytes were written: TCP connect failures and TLS
// handshake / certificate verification failures (Node-style codes, plus Bun's
// PascalCase connect codes). ECONNRESET, EPIPE, ETIMEDOUT, socket-closed and
// aborts are deliberately absent: they can occur after the body was sent.
const PRE_SEND_ERROR_CODES = new Set([
  'ECONNREFUSED',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'EADDRNOTAVAIL',
  'ConnectionRefused',
  'FailedToOpenSocket',
  'CERT_HAS_EXPIRED',
  'CERT_NOT_YET_VALID',
  'DEPTH_ZERO_SELF_SIGNED_CERT',
  'SELF_SIGNED_CERT_IN_CHAIN',
  'UNABLE_TO_GET_ISSUER_CERT_LOCALLY',
  'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
  'ERR_TLS_CERT_ALTNAME_INVALID',
]);
const PRE_SEND_MESSAGE =
  /\b(?:ECONNREFUSED|EHOSTUNREACH|ENETUNREACH|EADDRNOTAVAIL|ERR_TLS_CERT_ALTNAME_INVALID)\b/;

export function failedBeforeSend(err: unknown): boolean {
  const seen = new Set<unknown>();
  let cur: unknown = err;
  for (let depth = 0; depth < 4 && cur && typeof cur === 'object' && !seen.has(cur); depth++) {
    seen.add(cur);
    const { code, message } = cur as { code?: unknown; message?: unknown };
    if (typeof code === 'string' && PRE_SEND_ERROR_CODES.has(code)) {
      return true;
    }
    if (typeof message === 'string' && PRE_SEND_MESSAGE.test(message)) {
      return true;
    }
    cur = (cur as { cause?: unknown }).cause;
  }
  return false;
}

function postPinned(
  doFetch: typeof fetch,
  target: PinnedAlertTarget,
  payload: string,
  timeoutMs: number,
): Promise<Response> {
  const init: RequestInit & { tls?: { serverName: string } } = {
    body: payload,
    headers: {
      'content-type': 'application/json',
      ...(target.hostHeader ? { host: target.hostHeader } : {}),
    },
    method: 'POST',
    redirect: 'manual',
    signal: AbortSignal.timeout(timeoutMs),
  };
  if (target.serverName) {
    init.tls = { serverName: target.serverName };
  }
  return doFetch(target.url, init);
}
