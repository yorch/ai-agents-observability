import { getIngestBaseUrl } from './config';
import { isPlainRecord } from './fields';

export { getIngestBaseUrl };

/** Wall-clock bound on each health probe. */
export const HEALTH_PROBE_TIMEOUT_MS = 5_000;

function probe(path: string): Promise<Response> {
  return fetch(`${getIngestBaseUrl()}${path}`, {
    redirect: 'manual',
    signal: AbortSignal.timeout(HEALTH_PROBE_TIMEOUT_MS),
  });
}

/**
 * False when `/readyz` says ingest cannot reach Postgres, or gives no answer in time.
 * True when it says it can, and when it says nothing: a server without the route, or a
 * proxy that does not expose it. Its overall status is ignored, because that also covers
 * the object store.
 */
async function postgresIsUp(): Promise<boolean> {
  const body = await jsonObjectBody(await probe('/readyz'));
  const checks = body?.checks;
  const postgres = isPlainRecord(checks) ? checks.postgres : undefined;
  return typeof postgres !== 'string' || postgres === 'ok';
}

/**
 * Is ingest up, database included? `/health` makes no database call, and an ingest before
 * the 503 of `apps/ingest/src/lib/unavailable.ts` answers 500 to everything while Postgres
 * is down, so `/health` alone blamed the payload for the outage and deleted it.
 */
export async function serverIsUp(): Promise<boolean> {
  try {
    return (await probe('/health')).ok && (await postgresIsUp());
  } catch {
    return false;
  }
}

/**
 * Does this 5xx blame the payload? Only a 500 from a server that is up ({@link serverIsUp}).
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
