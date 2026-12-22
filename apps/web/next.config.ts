import path from 'node:path';
import type { NextConfig } from 'next';

import { buildCsp } from './src/lib/security-headers';

// Baseline security headers applied to every route. The reverse proxy (Traefik,
// nginx, or a CDN) can tighten these further. HSTS covers this host only:
// `includeSubDomains; preload` commits every other host on the operator's domain
// to HTTPS, so it is theirs to add at the proxy. CSP can be narrowed by switching
// script-src to a nonce-based policy generated per-request in middleware. The CSP below allows
// 'unsafe-inline' on script-src and style-src because Next.js injects inline
// hydration scripts and the theme-toggle script in layout.tsx uses
// dangerouslySetInnerHTML; a nonce-based CSP would remove that allowance but is
// a larger change (middleware + per-request nonce propagation).
async function headers() {
  return [
    {
      headers: [
        { key: 'Strict-Transport-Security', value: 'max-age=31536000' },
        { key: 'X-Frame-Options', value: 'DENY' },
        { key: 'X-Content-Type-Options', value: 'nosniff' },
        { key: 'Referrer-Policy', value: 'strict-origin-when-cross-origin' },
        { key: 'Permissions-Policy', value: 'camera=(), microphone=(), geolocation=()' },
        // One policy source, shared with src/proxy.ts (OAuth routes).
        { key: 'Content-Security-Policy', value: buildCsp() },
      ],
      source: '/(.*)',
    },
  ];
}

const nextConfig: NextConfig = {
  // `next dev` would otherwise write its own blocks into the tracked AGENTS.md on every start.
  // `experimental.agentUpgrade` below is the second of the two.
  agentRules: false,
  experimental: { agentUpgrade: false, useTypeScriptCli: true },
  headers,
  // The app never uses next/image. Without this, /_next/image is still served
  // and decodes images with sharp: an unauthenticated native-code surface that
  // has had RCE advisories.
  images: { unoptimized: true },
  output: 'standalone',
  // Prisma's generated client is gitignored and created at build time.
  // Next.js's file tracer doesn't reliably pick up generated code, so we
  // force-include it here so the standalone bundle contains the client.
  outputFileTracingIncludes: {
    '**': ['../../packages/db/src/generated/**/*'],
  },
  // Trace workspace deps from the monorepo root into the standalone bundle.
  outputFileTracingRoot: path.join(import.meta.dirname, '../../'),
  // keytar is a native node module pulled in transitively via @pkg/auth's
  // hook-binary keychain helpers. The web bundle never calls it, but Turbopack
  // walks the import graph — keep it external so server runtime resolves it
  // via require().
  serverExternalPackages: ['keytar'],
  // Workspace packages ship TS sources; let Next compile them on demand.
  transpilePackages: [
    '@ai-agents-observability/access',
    '@ai-agents-observability/actions',
    '@ai-agents-observability/auth',
    '@ai-agents-observability/db',
    '@ai-agents-observability/github',
    '@ai-agents-observability/oauth',
    '@ai-agents-observability/queries',
    '@ai-agents-observability/redaction',
  ],
};

export default nextConfig;
