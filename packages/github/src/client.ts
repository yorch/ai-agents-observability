import { enterpriseCompatibility } from '@octokit/plugin-enterprise-compatibility';
import { Octokit } from 'octokit';

const GITHUB_COM_HOST = 'https://github.com';
const GITHUB_COM_API = 'https://api.github.com';

/**
 * GITHUB_HOST as a full origin. The value is compared with, and prefixed to, URLs,
 * so a bare host ("github.com") would both be taken for GHES and build an invalid
 * URL. Unset or empty means github.com.
 */
export function normalizeGitHubHost(raw: string | undefined): string {
  const host = raw?.trim().replace(/\/+$/, '');
  if (!host) {
    return GITHUB_COM_HOST;
  }
  return /^https?:\/\//.test(host) ? host : `https://${host}`;
}

/**
 * Map a GitHub host origin to its REST API base. `https://github.com` →
 * `https://api.github.com`; any other (GHES) host → `<host>/api/v3`. Exported as
 * the single source of truth so services don't re-derive it inline.
 */
export function resolveApiBase(host: string): string {
  const origin = stripTrailingSlash(host);
  return isGhes(origin) ? `${origin}/api/v3` : GITHUB_COM_API;
}

function stripTrailingSlash(host: string): string {
  return host.replace(/\/+$/, '');
}

function isGhes(origin: string): boolean {
  return origin !== GITHUB_COM_HOST;
}

export type CreateGitHubClientOptions = {
  /** Override fetch for testing. */
  fetch?: typeof globalThis.fetch;
  host?: string;
  token: string;
};

export type GitHubClient = Octokit;

export function createGitHubClient(options: CreateGitHubClientOptions): GitHubClient {
  const host = normalizeGitHubHost(options.host ?? process.env.GITHUB_HOST);
  const baseUrl = resolveApiBase(host);
  const ghes = isGhes(host);

  const version = '0.0.0';
  const userAgent = `aiot/${version}`;

  const plugins = ghes ? [enterpriseCompatibility] : [];
  const OctokitWithPlugins = Octokit.plugin(...plugins);

  return new OctokitWithPlugins({
    auth: options.token,
    baseUrl,
    ...(options.fetch ? { request: { fetch: options.fetch } } : {}),
    userAgent,
  });
}
