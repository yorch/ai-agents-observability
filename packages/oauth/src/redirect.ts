// Redirect-URI rules (docs/mcp/DESIGN.md 1.3 and 1.4; RFC 8252; REVIEW F4).
//
//   https://...                     exact match
//   http://127.0.0.1[:port]/path    loopback IP literal: port ignored at authorize time
//   http://[::1][:port]/path        loopback IP literal: port ignored at authorize time
//   reverse-DNS / app scheme://...  exact match (cursor://, vscode://, com.example.app:/cb)
//
// Rejected: `localhost` (RFC 8252 section 8.3), fragments, userinfo, wildcards,
// whitespace/control characters, non-loopback http, and script/data-like schemes.

export type RedirectKind = 'https' | 'loopback' | 'custom';

export type ParsedRedirect =
  | { ok: true; kind: RedirectKind; normalized: string; url: URL }
  | { ok: false; reason: string };

const MAX_REDIRECT_URI_LENGTH = 2048;
const LOOPBACK_HOSTS: ReadonlySet<string> = new Set(['127.0.0.1', '[::1]']);

/** Schemes that must never be a redirect target, even as a "custom scheme". */
const FORBIDDEN_SCHEMES: ReadonlySet<string> = new Set([
  'javascript',
  'data',
  'file',
  'vbscript',
  'blob',
  'about',
  'ftp',
  'ws',
  'wss',
  'mailto',
  'tel',
  'sms',
  'view-source',
  'chrome',
  'chrome-extension',
  'intent',
]);

// biome-ignore lint/suspicious/noControlCharactersInRegex: rejecting control characters is the point
const CONTROL_OR_SPACE = /[\u0000- \u007f-\u009f]/;
const SCHEME_RE = /^[a-z][a-z0-9+.-]*$/;

export function parseRedirectUri(raw: unknown): ParsedRedirect {
  if (typeof raw !== 'string' || raw === '') {
    return { ok: false, reason: 'redirect_uri must be a non-empty string' };
  }
  if (raw.length > MAX_REDIRECT_URI_LENGTH) {
    return { ok: false, reason: 'redirect_uri is too long' };
  }
  if (CONTROL_OR_SPACE.test(raw)) {
    return { ok: false, reason: 'redirect_uri must not contain whitespace or control characters' };
  }
  if (raw.includes('#')) {
    return { ok: false, reason: 'redirect_uri must not contain a fragment' };
  }
  if (raw.includes('*')) {
    return { ok: false, reason: 'redirect_uri must not contain wildcards' };
  }
  if (raw.includes('\\')) {
    return { ok: false, reason: 'redirect_uri must not contain a backslash' };
  }

  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return { ok: false, reason: 'redirect_uri is not a valid absolute URI' };
  }
  if (url.username !== '' || url.password !== '') {
    return { ok: false, reason: 'redirect_uri must not contain userinfo' };
  }
  const scheme = url.protocol.slice(0, -1).toLowerCase();

  if (scheme === 'https') {
    const host = url.hostname.toLowerCase().replace(/\.$/, '');
    if (host === '' || host === 'localhost' || host.endsWith('.localhost')) {
      return { ok: false, reason: 'use a registrable https host, not localhost' };
    }
    return { kind: 'https', normalized: url.href, ok: true, url };
  }

  if (scheme === 'http') {
    const host = url.hostname.toLowerCase();
    if (host === 'localhost' || host.endsWith('.localhost')) {
      return {
        ok: false,
        reason: 'localhost is not accepted; use the loopback IP literal 127.0.0.1 or [::1]',
      };
    }
    if (!LOOPBACK_HOSTS.has(host)) {
      return { ok: false, reason: 'http is only accepted for the loopback IP literals' };
    }
    return { kind: 'loopback', normalized: url.href, ok: true, url };
  }

  if (!SCHEME_RE.test(scheme) || FORBIDDEN_SCHEMES.has(scheme)) {
    return { ok: false, reason: `scheme "${scheme}" is not accepted` };
  }
  // A private-use scheme needs something after it (host or path).
  if (url.host === '' && (url.pathname === '' || url.pathname === '/')) {
    return { ok: false, reason: 'custom-scheme redirect_uri needs a host or path' };
  }
  return { kind: 'custom', normalized: url.href, ok: true, url };
}

/** Validate a registration-time list: 1..10 entries, all acceptable, no duplicates. */
export function validateRegisteredRedirectUris(
  uris: unknown,
): { ok: true; uris: string[] } | { ok: false; reason: string } {
  if (!Array.isArray(uris) || uris.length < 1 || uris.length > 10) {
    return { ok: false, reason: 'redirect_uris must contain 1 to 10 entries' };
  }
  const out: string[] = [];
  for (const raw of uris) {
    const parsed = parseRedirectUri(raw);
    if (!parsed.ok) {
      return { ok: false, reason: parsed.reason };
    }
    if (!out.includes(parsed.normalized)) {
      out.push(parsed.normalized);
    }
  }
  return { ok: true, uris: out };
}

/**
 * Match a presented `redirect_uri` against the registered ones. Returns the
 * registered entry that matched, or null. Exact match on the parsed-and-normalised
 * form (no prefix, substring or case folding on the path), except that loopback
 * entries ignore the port.
 */
export function matchRedirectUri(registered: readonly string[], presented: unknown): string | null {
  const p = parseRedirectUri(presented);
  if (!p.ok) {
    return null;
  }
  for (const entry of registered) {
    const r = parseRedirectUri(entry);
    if (!r.ok || r.kind !== p.kind) {
      continue;
    }
    if (p.kind === 'loopback') {
      if (
        r.url.protocol === p.url.protocol &&
        r.url.hostname === p.url.hostname &&
        r.url.pathname === p.url.pathname &&
        r.url.search === p.url.search
      ) {
        return entry;
      }
    } else if (r.normalized === p.normalized) {
      return entry;
    }
  }
  return null;
}

/** `https`, `loopback` or `custom` for an already-accepted URI; null when unparseable. */
export function classifyRedirect(uri: string): RedirectKind | null {
  const p = parseRedirectUri(uri);
  return p.ok ? p.kind : null;
}

/** What the consent page shows as "where you will be sent": host, or the scheme. */
export function redirectDisplayHost(uri: string): string {
  const p = parseRedirectUri(uri);
  if (!p.ok) {
    return '';
  }
  return p.kind === 'custom' ? `${p.url.protocol}//${p.url.host}${p.url.pathname}` : p.url.host;
}

/** Append response/error parameters to a (previously matched) redirect URI. */
export function buildRedirectUrl(
  redirectUri: string,
  params: Record<string, string | undefined>,
): string {
  const url = new URL(redirectUri);
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined) {
      url.searchParams.set(k, v);
    }
  }
  return url.href;
}
