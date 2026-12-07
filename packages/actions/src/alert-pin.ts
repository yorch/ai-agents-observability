/**
 * Connect-time pinning for alert sink delivery (closes the DNS-rebinding window
 * left between `validateAlertTarget` resolving a host and `fetch` resolving it
 * again).
 *
 * `pinAlertTargets` turns a validated URL plus the addresses the validator
 * resolved into concrete requests that connect to an IP LITERAL, so the runtime
 * never performs a second lookup:
 *   - the URL host is replaced by the literal (IPv6 bracketed),
 *   - `Host` carries the original authority, so virtual hosting still works,
 *   - `serverName` is the original hostname, so TLS SNI and certificate
 *     verification still run against the name the operator configured (not the IP).
 *
 * Verified on Bun 1.4: `fetch('https://<ip>:p/', { headers: { Host }, tls: { serverName } })`
 * connects to the literal, sends the original Host, and fails with
 * ERR_TLS_CERT_ALTNAME_INVALID when the certificate does not match `serverName`.
 *
 * Every address is re-classified here (defence in depth: the pin must not trust
 * its caller), unless `allowInsecureDev` is set. A URL whose host is already an
 * IP literal needs no pin and is returned unchanged.
 *
 * Fail closed: every answer is classified BEFORE the attempt cap is applied (a bad
 * 4th address still refuses the delivery), and an address the URL cannot carry (the
 * WHATWG `hostname` setter silently ignores invalid input, e.g. a zone-id literal)
 * refuses the delivery rather than leaving the unpinned hostname in the URL.
 */
import { disallowedAddressReason } from './alert-target';

export type PinnedAlertTarget = {
  /** URL to fetch; the host is an IP literal unless the original was one already. */
  url: string;
  /** `Host` header value (original host plus any non-default port). Absent when not rewritten. */
  hostHeader?: string;
  /** TLS server name (SNI + certificate verification). Absent for http and unrewritten targets. */
  serverName?: string;
  /** The literal this target connects to, for operator logs only. */
  address: string;
};

export type PinOptions = { allowInsecureDev?: boolean };

/** Hard cap so a hostile resolver cannot make one delivery open many connections. */
export const MAX_PIN_ATTEMPTS = 3;

export function pinAlertTargets(
  value: string,
  addresses: string[],
  opts: PinOptions = {},
): PinnedAlertTarget[] {
  const url = new URL(value);
  const host = url.hostname;
  const alreadyLiteral = host.startsWith('[') || /^\d{1,3}(?:\.\d{1,3}){3}$/.test(host);
  if (alreadyLiteral) {
    if (opts.allowInsecureDev !== true && disallowedAddressReason(host) !== null) {
      return [];
    }
    return [{ address: host, url: url.toString() }];
  }
  if (opts.allowInsecureDev !== true) {
    for (const address of addresses) {
      if (disallowedAddressReason(address) !== null) {
        // Refuse the whole delivery rather than silently skipping: a mixed
        // public/private answer is the rebinding signature. Checked over ALL
        // addresses, before the attempt cap.
        return [];
      }
    }
  }
  const out: PinnedAlertTarget[] = [];
  for (const address of addresses.slice(0, MAX_PIN_ATTEMPTS)) {
    const pinned = new URL(value);
    const literal = address.includes(':') && !address.startsWith('[') ? `[${address}]` : address;
    pinned.hostname = literal;
    // The setter ignores values it cannot parse; verify it took effect.
    if (pinned.hostname === host) {
      return [];
    }
    out.push({
      address,
      hostHeader: url.host,
      ...(url.protocol === 'https:' ? { serverName: host } : {}),
      url: pinned.toString(),
    });
  }
  return out;
}
