import { AgentType } from '@ai-agents-observability/db';
import { notFound } from 'next/navigation';

import { decodeSegment, teamSlugFromParam } from './team-path';

// Parsers for values that arrive in a URL. An id or number the database would refuse must end in
// a 404 or a dropped filter, never in a Prisma error and the error page.

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PG_INT_MAX = 2_147_483_647;

export function isUuid(value: unknown): value is string {
  return typeof value === 'string' && UUID_RE.test(value);
}

/** A uuid search param, or undefined (the filter is dropped). */
export function uuidParam(value: string | string[] | undefined): string | undefined {
  return isUuid(value) ? value : undefined;
}

/** A known agent type, or undefined (the filter is dropped). */
export function agentParam(value: string | string[] | null | undefined): string | undefined {
  return typeof value === 'string' && Object.hasOwn(AgentType, value) ? value : undefined;
}

/** A positive integer that fits a Postgres `int`, or null. */
export function intParam(value: string | undefined): number | null {
  if (!value || !/^\d+$/.test(value)) {
    return null;
  }
  const n = Number(value);
  return n > 0 && n <= PG_INT_MAX ? n : null;
}

/** Free text for a query: first value, trimmed, without NUL (Postgres rejects it in text). */
export function textParam(value: string | string[] | undefined): string {
  const first = Array.isArray(value) ? value[0] : value;
  return (first ?? '').replaceAll('\0', '').trim();
}

/**
 * Dynamic path params of a PAGE. Next hands pages the segments still percent-encoded, so they are
 * decoded here, once: `slug` becomes the stored team slug, `id` must be a uuid. Anything malformed
 * is a 404.
 */
export async function pageParams<T extends Record<string, string>>(params: Promise<T>): Promise<T> {
  const out: Record<string, string> = {};
  for (const [key, raw] of Object.entries(await params)) {
    const value = decodeSegment(raw);
    if (value === null || value.includes('\0') || (key === 'id' && !isUuid(value))) {
      return notFound();
    }
    out[key] = key === 'slug' ? teamSlugFromParam(raw) : value;
  }
  return out as T;
}
