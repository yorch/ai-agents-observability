import { createHash } from 'node:crypto';

import {
  type AttributionEvent,
  computeSessionAttribution,
  type PriceTable,
} from '@ai-agents-observability/schemas';

import { computeCostUsd, resolveModelPrice } from './cost';
import { issuedToolUseIds, TOOL_USE_IDS_METADATA_KEY } from './turn-linkage';

/**
 * What to change in one Claude Code session that was billed once per transcript LINE.
 *
 * Claude Code writes one `assistant` line per content block, and each repeats the usage of
 * the whole API message. Hooks up to 3.3.0 sent a `Stop` with that usage for every line, so
 * a message of three lines was counted three times. The right rows are one `Stop` per
 * message, under the id of its first line: exactly what the corrected hook sends.
 *
 * Pure: no database, no clock. `jobs/repair-claude-usage.ts` reads and writes.
 */

// The id scheme of `apps/hook` (lib/uuid5.ts, lib/claude-turns.ts), restated because ingest
// cannot import a CLI. Stored history depends on it, so it cannot change;
// test/claude-usage-repair.test.ts holds the two together.
const IMPORT_NAMESPACE = Buffer.from('6f1a4e2c9b3d5a8ebc112f0a9d4e7c63', 'hex');

export function stopEventId(seed: string): string {
  const hash = createHash('sha1').update(IMPORT_NAMESPACE).update(`${seed}:stop`).digest();
  hash[6] = ((hash[6] ?? 0) & 0x0f) | 0x70;
  hash[8] = ((hash[8] ?? 0) & 0x3f) | 0x80;
  const hex = hash.toString('hex', 0, 16);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

const TOKEN_COLUMNS = [
  'input_tokens',
  'output_tokens',
  'cache_read_tokens',
  'cache_creation_tokens',
] as const;
type TokenColumn = (typeof TOKEN_COLUMNS)[number];
export type Tokens = Record<TokenColumn, number>;

const USAGE_FIELD: Record<TokenColumn, string> = {
  cache_creation_tokens: 'cache_creation_input_tokens',
  cache_read_tokens: 'cache_read_input_tokens',
  input_tokens: 'input_tokens',
  output_tokens: 'output_tokens',
};

type TranscriptLine = {
  eventId: string;
  model: string | null;
  tokens: Tokens | null;
  toolUseIds: string[];
  /** Null when the line has no usable timestamp: then no stored row can be tied to it. */
  ts: number | null;
};

/** One API message: its lines in file order. */
export type MessageGroup = TranscriptLine[];

type Json = Record<string, unknown>;
const isObject = (value: unknown): value is Json =>
  typeof value === 'object' && value !== null && !Array.isArray(value);
const text = (value: unknown): string | null =>
  typeof value === 'string' && value.length > 0 ? value : null;

/**
 * The ids of an assistant line that is no longer JSON: redaction used to cut into the
 * encoded line now and then. A wrong guess is harmless, since an id only counts when a
 * stored row has it.
 */
function salvage(line: string): Json | null {
  const messageId = /"id":"(msg_\w+)"/.exec(line)?.[1];
  const uuid = [...line.matchAll(/"uuid":"([0-9a-f-]{36})"/g)].at(-1)?.[1];
  if (!messageId || !uuid || !line.includes('"role":"assistant"')) {
    return null;
  }
  const timestamp = [...line.matchAll(/"timestamp":"([^"\\]+)"/g)].at(-1)?.[1];
  return { message: { id: messageId }, timestamp, type: 'assistant', uuid };
}

function assistantEntry(line: string): Json | null {
  let entry: unknown;
  try {
    entry = JSON.parse(line);
  } catch {
    entry = salvage(line);
  }
  return isObject(entry) && entry.type === 'assistant' ? entry : null;
}

function readLine(entry: Json, message: Json): TranscriptLine | null {
  const stamp = text(entry.timestamp);
  // Same normalization as the hook, whose id seed falls back to it.
  const iso = stamp && !/(?:Z|[+-]\d{2}:\d{2})$/.test(stamp) ? `${stamp}Z` : stamp;
  const ms = iso ? Date.parse(iso) : Number.NaN;
  const seed = text(entry.uuid) ?? iso;
  if (!seed) {
    return null;
  }

  const usage = isObject(message.usage) ? message.usage : {};
  const tokens = Object.fromEntries(
    TOKEN_COLUMNS.map((column) => {
      const value = usage[USAGE_FIELD[column]];
      return [
        column,
        typeof value === 'number' && Number.isFinite(value) ? Math.max(0, Math.trunc(value)) : 0,
      ];
    }),
  ) as Tokens;
  const content = Array.isArray(message.content) ? message.content : [];
  return {
    eventId: stopEventId(seed),
    model: text(message.model),
    tokens: TOKEN_COLUMNS.some((c) => tokens[c] > 0) ? tokens : null,
    toolUseIds: content
      .filter((block) => isObject(block) && block.type === 'tool_use')
      .flatMap((block) => text((block as Json).id) ?? []),
    ts: Number.isNaN(ms) ? null : ms,
  };
}

/** Groups a transcript's assistant lines by API message, in file order. */
export function groupMessages(lines: Iterable<string>): MessageGroup[] {
  const groups: MessageGroup[] = [];
  const byMessageId = new Map<string, MessageGroup>();
  for (const raw of lines) {
    const entry = assistantEntry(raw);
    if (!entry) {
      continue;
    }
    const message = isObject(entry.message) ? entry.message : {};
    const line = readLine(entry, message);
    if (!line) {
      continue;
    }
    const messageId = text(message.id);
    const known = messageId ? byMessageId.get(messageId) : undefined;
    if (known) {
      known.push(line);
      continue;
    }
    const group = [line];
    groups.push(group);
    if (messageId) {
      byMessageId.set(messageId, group);
    }
  }
  return groups;
}

/** A stored event, with the columns a repair reads or writes. Costs are NUMERIC as text. */
export type StoredEvent = {
  agent_type: string;
  attributed_cost_usd: string | null;
  cache_creation_tokens: number | null;
  cache_read_tokens: number | null;
  cost_usd: string | null;
  downstream_cost_usd: string | null;
  event_id: string;
  event_type: string;
  input_tokens: number | null;
  /** Null except on a Stop. */
  metadata: unknown;
  model: string | null;
  output_tokens: number | null;
  parent_event_id: string | null;
  tool_output_bytes: number | null;
  ts: Date;
  turn_number: number | null;
};

export type EventRef = { eventId: string; ts: Date };
export type SessionTotals = Tokens & { costUsd: number };

export type SessionPlan = {
  after: SessionTotals;
  /** Surplus rows, including the ones a `copies` entry replaces. */
  deletes: EventRef[];
  /** Messages whose first line has no row: copy a later line's row to the first line's id. */
  copies: { from: EventRef; to: EventRef }[];
  /** Rows to rewrite, in their final state. A copied row is among them under its new id. */
  updates: StoredEvent[];
  /** Turns found in the transcript. */
  matched: number;
  /** Usage rows this transcript does not account for. Never changed. */
  unmatched: number;
};

export const rowKey = (eventId: string, ts: Date | number): string => `${eventId}|${Number(ts)}`;

function isMainStop(row: StoredEvent): boolean {
  // `agent_id` marks a subagent's turn: a file of its own, sent by the corrected hook only.
  return row.event_type === 'Stop' && !(isObject(row.metadata) && 'agent_id' in row.metadata);
}

/** The first-line rows the plan would have to create, to look up who else holds them. */
export function missingFirstRows(groups: MessageGroup[], rows: StoredEvent[]): EventRef[] {
  const stored = new Set(rows.map((r) => rowKey(r.event_id, r.ts)));
  const has = (line: TranscriptLine) =>
    line.ts !== null && stored.has(rowKey(line.eventId, line.ts));
  return groups.flatMap((group) => {
    const [first] = group;
    return first && first.ts !== null && !has(first) && group.some(has)
      ? [{ eventId: first.eventId, ts: new Date(first.ts) }]
      : [];
  });
}

/** Sums in millionths, the scale costs are stored at, so the total does not drift. */
export function totalsOf(rows: Iterable<StoredEvent>): SessionTotals {
  const totals = {
    cache_creation_tokens: 0,
    cache_read_tokens: 0,
    input_tokens: 0,
    output_tokens: 0,
  };
  let micros = 0;
  for (const row of rows) {
    for (const column of TOKEN_COLUMNS) {
      totals[column] += row[column] ?? 0;
    }
    micros += Math.round(Number(row.cost_usd ?? 0) * 1e6);
  }
  return { ...totals, costUsd: micros / 1e6 };
}

/** The one row that stays for a message, before turn numbers are settled. */
function mergeRows(
  group: MessageGroup,
  members: StoredEvent[],
  base: StoredEvent,
  priceTable: PriceTable,
): StoredEvent {
  const kept = { ...base };
  const reported = [...members, ...group.flatMap((line) => line.tokens ?? [])];
  if (reported.some((r) => r.input_tokens !== null)) {
    // The lines repeat one usage. Where they differ, the largest is the message's and the
    // sum never is.
    for (const column of TOKEN_COLUMNS) {
      kept[column] = Math.max(...reported.map((r) => r[column] ?? 0));
    }
    kept.model ??=
      members.find((m) => m.model)?.model ?? group.find((l) => l.model)?.model ?? 'unknown';
    // Priced again only if the tokens moved: a repair must not reprice history on the side.
    if (kept.model !== base.model || TOKEN_COLUMNS.some((c) => kept[c] !== base[c])) {
      kept.cost_usd = computeCostUsd(
        kept.model,
        kept.input_tokens ?? 0,
        kept.output_tokens ?? 0,
        kept.cache_read_tokens ?? 0,
        kept.cache_creation_tokens ?? 0,
        priceTable,
      ).toFixed(6);
    }
  }
  const toolUseIds = [
    ...new Set([
      ...group.flatMap((line) => line.toolUseIds),
      ...members.flatMap((m) => issuedToolUseIds(m.metadata)),
    ]),
  ];
  if (toolUseIds.length > 0) {
    kept.metadata = {
      ...(isObject(base.metadata) ? base.metadata : {}),
      [TOOL_USE_IDS_METADATA_KEY]: toolUseIds,
    };
  }
  return kept;
}

const sameCost = (a: string | null, b: string | null): boolean =>
  a === b || (a !== null && b !== null && Number(a) === Number(b));

function differs(a: StoredEvent, b: StoredEvent): boolean {
  return (
    a.turn_number !== b.turn_number ||
    a.parent_event_id !== b.parent_event_id ||
    a.model !== b.model ||
    TOKEN_COLUMNS.some((c) => a[c] !== b[c]) ||
    !sameCost(a.cost_usd, b.cost_usd) ||
    !sameCost(a.attributed_cost_usd, b.attributed_cost_usd) ||
    !sameCost(a.downstream_cost_usd, b.downstream_cost_usd) ||
    issuedToolUseIds(a.metadata).join() !== issuedToolUseIds(b.metadata).join()
  );
}

/**
 * The repair for one session. No `deletes` and no `updates` means it is right as it stands:
 * a session is only touched when it holds a surplus row, or a tool row still pointing at
 * one, so sessions sent by the corrected hook and sessions already repaired are left alone.
 *
 * `heldElsewhere` names first-line rows ({@link missingFirstRows}) that another session
 * holds, as happens when a resumed session copied its history. Their id cannot be used
 * twice, so the message's earliest row here stays under its own id.
 */
export function planSessionRepair(
  groups: MessageGroup[],
  rows: StoredEvent[],
  priceTable: PriceTable,
  heldElsewhere: ReadonlySet<string> = new Set(),
): SessionPlan {
  const stops = new Map(rows.filter(isMainStop).map((r) => [rowKey(r.event_id, r.ts), r]));
  const matched = new Set<StoredEvent>();
  const deletes: EventRef[] = [];
  const copies: SessionPlan['copies'] = [];
  /** Any line's id -> the row that stands for its message, and the message's position. */
  const turnOf = new Map<string, { kept: StoredEvent | null; position: number }>();
  /** Final row -> the stored row it starts from. */
  const final = new Map<StoredEvent, StoredEvent>();
  let lastLineAt = 0;

  for (const [index, group] of groups.entries()) {
    const members: StoredEvent[] = [];
    for (const line of group) {
      lastLineAt = Math.max(lastLineAt, line.ts ?? 0);
      const row = line.ts === null ? undefined : stops.get(rowKey(line.eventId, line.ts));
      if (row && !matched.has(row)) {
        matched.add(row);
        members.push(row);
      }
    }
    const [first] = group;
    const [base] = members;
    let kept: StoredEvent | null = null;
    if (first && base) {
      kept = mergeRows(group, members, base, priceTable);
      let surplus = members.slice(1);
      if (
        base.event_id !== first.eventId &&
        first.ts !== null &&
        !heldElsewhere.has(rowKey(first.eventId, first.ts))
      ) {
        kept.event_id = first.eventId;
        kept.ts = new Date(first.ts);
        copies.push({
          from: { eventId: base.event_id, ts: base.ts },
          to: { eventId: kept.event_id, ts: kept.ts },
        });
        surplus = members;
      }
      deletes.push(...surplus.map((r) => ({ eventId: r.event_id, ts: r.ts })));
      final.set(kept, base);
    }
    for (const line of group) {
      turnOf.set(line.eventId, { kept, position: index + 1 });
    }
  }

  const unmatched = [...stops.values()].filter(
    (r) => r.input_tokens !== null && !matched.has(r),
  ).length;
  const surplusIds = new Set(deletes.map((d) => d.eventId));
  for (const [id, turn] of turnOf) {
    if (turn.kept && turn.kept.event_id !== id) {
      surplusIds.add(id);
    }
  }
  if (
    deletes.length === 0 &&
    !rows.some((r) => r.parent_event_id !== null && surplusIds.has(r.parent_event_id))
  ) {
    return {
      after: totalsOf(rows),
      copies: [],
      deletes: [],
      matched: matched.size,
      unmatched,
      updates: [],
    };
  }

  // A turn's number is its message's position, unless some turn in the middle of the session
  // is not in the transcript: numbers could then collide, so the kept rows keep theirs. Turns
  // after the transcript's end are always numbered higher and do no harm.
  const placed = (r: StoredEvent) =>
    matched.has(r) || (r.parent_event_id !== null && turnOf.has(r.parent_event_id));
  const renumber = !rows.some(
    (r) => r.turn_number !== null && !placed(r) && r.ts.getTime() <= lastLineAt,
  );
  if (renumber) {
    for (const turn of turnOf.values()) {
      if (turn.kept) {
        turn.kept.turn_number = turn.position;
      }
    }
  }

  for (const row of rows) {
    if (matched.has(row)) {
      continue;
    }
    const next = { ...row };
    const turn = row.parent_event_id === null ? undefined : turnOf.get(row.parent_event_id);
    if (turn?.kept) {
      next.parent_event_id = turn.kept.event_id;
      next.turn_number = turn.kept.turn_number;
    } else if (turn && renumber) {
      next.turn_number = turn.position;
    }
    final.set(next, row);
  }

  const linked: AttributionEvent[] = [...final.keys()]
    .filter((r) => r.turn_number !== null)
    .map((r) => ({
      agentType: r.agent_type,
      cacheCreationTokens: r.cache_creation_tokens,
      cacheReadTokens: r.cache_read_tokens,
      costUsd: r.cost_usd === null ? null : Number(r.cost_usd),
      eventId: r.event_id,
      eventType: r.event_type,
      inputTokens: r.input_tokens,
      model: r.model,
      toolOutputBytes: r.tool_output_bytes,
      ts: r.ts,
      turnNumber: r.turn_number,
    }));
  const attribution = new Map(
    computeSessionAttribution(linked, (_agent, model) => resolveModelPrice(model, priceTable)).map(
      (a) => [rowKey(a.eventId, a.ts), a],
    ),
  );
  for (const row of final.keys()) {
    if (row.event_type === 'PostToolUse' && row.turn_number !== null) {
      const share = attribution.get(rowKey(row.event_id, row.ts));
      row.attributed_cost_usd = share?.attributedCostUsd?.toFixed(6) ?? null;
      row.downstream_cost_usd = share?.downstreamCostUsd?.toFixed(6) ?? null;
    }
  }

  return {
    after: totalsOf(final.keys()),
    copies,
    deletes,
    matched: matched.size,
    unmatched,
    updates: [...final].filter(([next, stored]) => differs(next, stored)).map(([next]) => next),
  };
}
