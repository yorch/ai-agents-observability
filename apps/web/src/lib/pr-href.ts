import { getConfig } from '@/lib/config';

/**
 * The web URL of a pull request on the GitHub this deployment signs in with.
 * `GITHUB_HOST` is `https://github.com` unless the deployment uses GitHub Enterprise
 * Server, where a hardcoded github.com link opened a page that does not exist.
 */
export function prHref(
  pr: { prNumber: number; repoName: string; repoOwner: string },
  host: string = getConfig().githubHost,
): string {
  const base = host.replace(/\/+$/, '');
  return `${base}/${encodeURIComponent(pr.repoOwner)}/${encodeURIComponent(pr.repoName)}/pull/${pr.prNumber}`;
}
