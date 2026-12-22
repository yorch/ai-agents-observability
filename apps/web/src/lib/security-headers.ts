// The ONE content-security policy for apps/web, shared by next.config.ts (global
// headers) and src/proxy.ts (OAuth consent/approval responses). Kept free of path
// aliases, `next/*` and runtime-specific imports so next.config.ts can import it.
//
// Why shared: a header set by the proxy overwrites the same-named header from
// next.config `headers()` (verified for Next 16.3.1; see
// test/oauth-effective-headers.test.ts), so a proxy that sets its own CSP REPLACES
// the global one. The consent and approval pages render attacker-influenced text
// (client name, redirect, tool summary), so they must carry the full policy.

/**
 * Directives of the app-wide policy. 'unsafe-inline' on script-src and style-src is
 * required by Next's inline hydration scripts and the theme-toggle script in
 * layout.tsx; a nonce-based policy would remove it but is a larger change.
 * `dev` adds 'unsafe-eval' for React's development build only (never production).
 */
export function cspDirectives(dev: boolean = process.env.NODE_ENV === 'development'): string[] {
  return [
    "default-src 'self'",
    `script-src 'self' 'unsafe-inline'${dev ? " 'unsafe-eval'" : ''}`,
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data:",
    "font-src 'self'",
    "connect-src 'self'",
    "object-src 'none'",
    "base-uri 'self'",
    "form-action 'self'",
    "frame-ancestors 'none'",
  ];
}

/** The global policy string. */
export function buildCsp(dev?: boolean): string {
  return cspDirectives(dev).join('; ');
}

/**
 * The policy for the OAuth consent/approval routes: the global directives with
 * `frame-ancestors 'none'` ensured (already part of the global list; repeated so the
 * clickjacking guarantee survives a future edit of the shared list) and WITHOUT
 * `form-action`: browsers apply it to the redirect after a form POST, which
 * would block the custom-scheme and loopback redirects (DESIGN 1.5).
 */
export function buildOAuthCsp(dev?: boolean): string {
  const rest = cspDirectives(dev).filter(
    (d) => !d.startsWith('frame-ancestors') && !d.startsWith('form-action'),
  );
  return [...rest, "frame-ancestors 'none'"].join('; ');
}
