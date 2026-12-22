import { normalizeGitHubHost } from '@ai-agents-observability/github';

export const GITHUB_COM_HOST = 'https://github.com';

export function getGitHubHost(): string {
  return normalizeGitHubHost(process.env.GITHUB_HOST);
}

export function getOAuthBase(host: string): string {
  return host === GITHUB_COM_HOST ? 'https://github.com' : host;
}
