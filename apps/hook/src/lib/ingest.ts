import { getIngestBaseUrl } from './config';
import { isPlainRecord } from './fields';

export { getIngestBaseUrl };

/** Wall-clock bound on a /health probe. */
export const HEALTH_PROBE_TIMEOUT_MS = 5_000;

/** True if ingest's /health answers 2xx within HEALTH_PROBE_TIMEOUT_MS. */
export async function serverIsUp(): Promise<boolean> {
  try {
    const res = await fetch(`${getIngestBaseUrl()}/health`, {
      redirect: 'manual',
      signal: AbortSignal.timeout(HEALTH_PROBE_TIMEOUT_MS),
    });
    return res.ok;
  } catch {
    return false;
  }
}

/**
 * Does this 5xx blame the payload? Only a 500 from a server whose /health answers.
 * 502, 503 and 504 come from the proxy in front of a server that is down or
 * restarting (or from ingest saying its storage is), which is an outage exactly
 * like a refused connection: counting it deleted a queue in under ten minutes that
 * the same outage without a proxy would have kept for seven days.
 */
export async function isPayloadFailure(status: number): Promise<boolean> {
  return status === 500 && (await serverIsUp());
}

/** The parsed body of a 2xx that is a JSON object, else null. */
export async function jsonObjectBody(res: Response): Promise<Record<string, unknown> | null> {
  const text = await res.text(); // a broken connection throws: that is a network error
  try {
    const body: unknown = JSON.parse(text);
    return isPlainRecord(body) ? body : null;
  } catch {
    return null;
  }
}

export function isRedirect(res: Response): boolean {
  return res.status >= 300 && res.status < 400;
}

/**
 * What to tell the user when whatever answered is not ingest: a redirect, or a 2xx
 * without ingest's JSON (the web app, an SSO proxy, a captive portal). Every request
 * is sent with `redirect: 'manual'`, because a followed one ends on a login page
 * whose 200 reads as "delivered".
 */
export function notIngestMessage(res: Response): string {
  let what = `HTTP ${res.status} without an ingest response`;
  if (isRedirect(res)) {
    let host = 'elsewhere';
    try {
      host = new URL(res.headers.get('location') ?? '', getIngestBaseUrl()).host;
    } catch {
      // no usable Location
    }
    what = `HTTP ${res.status} redirect to ${host}`;
  }
  return `Not the ingest server (${what}) — check \`aiot config show\` and any login proxy or captive portal`;
}
