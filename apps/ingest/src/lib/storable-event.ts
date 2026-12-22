import type { Event } from '@ai-agents-observability/schemas';

/**
 * The gap between what the wire schema accepts and what Postgres can store.
 *
 * `EventSchema` is shared with hooks already installed on developer machines, so it stays
 * permissive. But a batch is written in one multi-row INSERT, so a single value Postgres
 * refuses used to fail every event in the request with a 500, and the hook retried the
 * same batch until it gave up and dropped all of it. Values are repaired here when that
 * loses nothing (NUL bytes, broken surrogates) and the one event is refused otherwise.
 */

const INT4_MAX = 2_147_483_647;
// Token counts also feed `cost_usd NUMERIC(12, 6)`, which stops just short of $1M. At the
// dearest shipped rates four counts at this bound still fit; int4 counts would not.
const MAX_TOKENS = 900_000_000;
// Every one of these columns is in a btree index, whose entries are capped at ~2.7 kB.
const MAX_INDEXED_CHARS = 512;
// Deep enough for any real metadata, shallow enough that no recursion can overflow.
const MAX_DEPTH = 64;

// Coding agents did not exist before this; anything older is a broken clock.
const MIN_TS_MS = Date.UTC(2020, 0, 1);
const MAX_CLOCK_SKEW_MS = 24 * 60 * 60 * 1000;

function cleanString(value: string): string {
  // Postgres text and jsonb cannot hold U+0000, and jsonb refuses a lone surrogate.
  return value.replaceAll('\u0000', '').toWellFormed();
}

/**
 * Deep-copies a parsed JSON value with every string made storable. Throws when it is
 * nested past {@link MAX_DEPTH}.
 */
export function toStorableJson(value: unknown, depth = 0): unknown {
  if (typeof value === 'string') {
    return cleanString(value);
  }
  if (value === null || typeof value !== 'object') {
    return value;
  }
  if (depth >= MAX_DEPTH) {
    throw new RangeError('JSON nested too deeply');
  }
  if (Array.isArray(value)) {
    return value.map((v) => toStorableJson(v, depth + 1));
  }
  // fromEntries, not assignment: a key named `__proto__` must stay plain data.
  return Object.fromEntries(
    Object.entries(value).map(([k, v]) => [cleanString(k), toStorableJson(v, depth + 1)]),
  );
}

/** Whether Postgres can store this event; see the note at the top of the file. */
export function isStorableEvent(event: Event, now: number = Date.now()): boolean {
  const ts = Date.parse(event.ts);
  if (!(ts >= MIN_TS_MS && ts <= now + MAX_CLOCK_SKEW_MS)) {
    return false;
  }
  const { llm, tool } = event;
  const ints = [
    event.turn_number,
    event.session_context.git?.pr_number,
    tool?.duration_ms,
    tool?.exit_status,
    tool?.input_bytes,
    tool?.output_bytes,
  ];
  if (ints.some((n) => n != null && Math.abs(n) > INT4_MAX)) {
    return false;
  }
  const tokens = llm
    ? [llm.input_tokens, llm.output_tokens, llm.cache_read_tokens, llm.cache_creation_tokens]
    : [];
  if (tokens.some((n) => n > MAX_TOKENS)) {
    return false;
  }
  const indexed = [
    tool?.name,
    tool?.action,
    tool?.mcp_server,
    tool?.skill,
    tool?.tool_use_id,
    event.session_context.git?.owner,
    event.session_context.git?.repo,
    event.metadata.notification_kind,
  ];
  return !indexed.some((s) => typeof s === 'string' && s.length > MAX_INDEXED_CHARS);
}
