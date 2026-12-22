const OAUTH_CALLBACK_PATH = '/api/auth/callback';

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

/**
 * Resolves the origin that the browser can reach. A reverse proxy may expose a
 * public host while Next receives an internal container URL, so production
 * OAuth must use APP_BASE_URL rather than the request URL. Plain http is accepted for this
 * machine only (a local trial of the production build): nothing leaves the device.
 */
export function publicAppOrigin({
  appBaseUrl,
  requestUrl,
  isProduction,
}: {
  appBaseUrl?: string | undefined;
  requestUrl: string;
  isProduction: boolean;
}): string {
  if (appBaseUrl) {
    const url = new URL(appBaseUrl);
    if (isProduction && url.protocol !== 'https:' && !LOOPBACK_HOSTS.has(url.hostname)) {
      throw new Error('APP_BASE_URL must use HTTPS in production');
    }
    return url.origin;
  }

  if (isProduction) {
    throw new Error('APP_BASE_URL is required for OAuth in production');
  }

  return new URL(requestUrl).origin;
}

export function oauthCallbackUrl(origin: string): string {
  return new URL(OAUTH_CALLBACK_PATH, origin).toString();
}
