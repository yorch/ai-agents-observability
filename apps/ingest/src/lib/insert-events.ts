import { Prisma } from '@ai-agents-observability/db';
import {
  type Event,
  mergeRunKind,
  type RunKindDb,
  runKindToDbEnum,
  stripContentBearingKeys,
} from '@ai-agents-observability/schemas';

import { computeCostUsd } from './cost';
import type { PriceTableRegistry } from './price-tables';

type RawDb = {
  $queryRaw: <T>(query: Prisma.Sql) => Promise<T>;
};

export type InsertResult = {
  accepted: number;
  /** The events this call stored, each once: the only ones to add to session totals. */
  acceptedEvents: Event[];
  deduped: number;
  /** Models seen in this batch that were absent from the price table. */
  unknownModels: Set<string>;
};

/** The unique key `events` dedupes on. */
const eventKey = (eventId: string, ts: Date | string) => `${eventId}|${new Date(ts).getTime()}`;

export async function insertEventsBatch(
  db: RawDb,
  batch: Event[],
  userId: string,
  priceTables: PriceTableRegistry,
): Promise<InsertResult> {
  const unknownModels = new Set<string>();
  // The INSERT stores a repeated event once and cannot say which copy it kept, so drop
  // repeats here or the caller would count each copy.
  const unique = new Map<string, Event>();
  for (const e of batch) {
    const key = eventKey(e.event_id, e.ts);
    if (!unique.has(key)) {
      unique.set(key, e);
    }
  }
  const events = [...unique.values()];
  if (events.length === 0) {
    return { accepted: 0, acceptedEvents: [], deduped: 0, unknownModels };
  }

  // One run_kind per session for the whole batch, by the same merge rule
  // upsertSessions applies to the session row (packages/schemas mergeRunKind).
  // Written per event rather than taken per event so that a batch whose
  // SessionStart omitted the field cannot leave half its events INTERACTIVE and
  // half CI — events.run_kind is read without a sessions join on most paths, so a
  // within-batch split would be invisible and permanent.
  const runKindBySession = new Map<string, RunKindDb>();
  for (const e of events) {
    const claimed = runKindToDbEnum(e.session_context.run_kind);
    const seen = runKindBySession.get(e.session_id);
    runKindBySession.set(e.session_id, seen ? mergeRunKind(seen, claimed) : claimed);
  }

  const rows = events.map((e) => {
    const costUsd = e.llm
      ? computeCostUsd(
          e.llm.model,
          e.llm.input_tokens,
          e.llm.output_tokens,
          e.llm.cache_read_tokens,
          e.llm.cache_creation_tokens,
          priceTables.resolve(e.agent_type),
          unknownModels,
          e.agent_type,
        )
      : null;

    // Tool names stored raw; disambiguate by (agent_type, tool_name) at query time when needed.
    //
    // `tool_use_id` is persisted as its own column rather than left in the
    // metadata jsonb it used to ride in: `jobs/link-turn-events.ts` joins on
    // `(session_id, tool_use_id)`, and a jsonb extraction over the events
    // hypertable cannot use an index (P14-006).
    //
    // Server-side half of P14-008. The capture-side fix is in the hook, but the
    // hook is a binary developers install and upgrade on their own schedule, so
    // an un-upgraded machine keeps sending the pre-fix shape for as long as it
    // runs. This is the choke point an operator controls, and the last one before
    // the value becomes a durable, unredacted JSONB row. NAME rule only
    // (packages/schemas/src/metadata-safety.ts) — the shape rule would strip
    // legitimate derived values, including the `tool_use_ids` array the
    // turn-linkage join above depends on.
    const metadataJson = JSON.stringify(stripContentBearingKeys(e.metadata));

    return Prisma.sql`(
      ${e.event_id}::uuid,
      ${e.session_id}::uuid,
      ${userId}::uuid,
      ${new Date(e.ts)},
      ${e.agent_type},
      ${e.event_type},
      ${e.turn_number ?? null},
      ${e.parent_event_id ?? null}::uuid,
      ${e.tool?.name ?? null},
      ${e.tool?.category ?? null},
      ${e.tool?.input_hash ?? null},
      ${e.tool?.target_hash ?? null},
      ${e.tool?.action ?? null},
      ${e.tool?.input_bytes ?? null},
      ${e.tool?.output_bytes ?? null},
      ${e.tool?.duration_ms ?? null},
      ${e.tool?.exit_status ?? null},
      ${e.tool?.was_denied ?? null},
      ${e.tool?.was_interrupted ?? null},
      ${e.tool?.mcp_server ?? null},
      ${e.tool?.mcp_tool ?? null},
      ${e.tool?.subagent_type ?? null},
      ${e.tool?.tool_use_id ?? null},
      ${e.tool?.skill ?? null},
      ${null},
      ${e.tool?.slash_command ?? (typeof e.metadata.slash_command === 'string' ? e.metadata.slash_command : null)},
      ${e.llm?.model ?? null},
      ${e.llm?.input_tokens ?? null},
      ${e.llm?.output_tokens ?? null},
      ${e.llm?.cache_read_tokens ?? null},
      ${e.llm?.cache_creation_tokens ?? null},
      ${costUsd},
      ${e.session_context.mode},
      ${runKindBySession.get(e.session_id) ?? runKindToDbEnum(e.session_context.run_kind)},
      ${typeof e.metadata.notification_kind === 'string' ? e.metadata.notification_kind : null},
      ${metadataJson}::jsonb
    )`;
  });

  // RETURNING tells us exactly which events were newly inserted vs dropped
  // by ON CONFLICT. The caller needs this to avoid double-counting session
  // aggregates when a retry replays an already-accepted batch.
  const returned = await db.$queryRaw<{ event_id: string; ts: Date }[]>(
    Prisma.sql`
      INSERT INTO events (
        event_id, session_id, user_id, ts,
        agent_type, event_type, turn_number, parent_event_id,
        tool_name, tool_category, tool_input_hash,
        tool_target_hash, tool_action,
        tool_input_bytes, tool_output_bytes, tool_duration_ms,
        tool_exit_status, tool_was_denied, tool_was_interrupted,
        mcp_server, mcp_tool, subagent_type, tool_use_id,
        skill_name, skill_path, slash_command,
        model, input_tokens, output_tokens,
        cache_read_tokens, cache_creation_tokens, cost_usd,
        mode, run_kind, notification_kind, metadata
      ) VALUES ${Prisma.join(rows)}
      ON CONFLICT (event_id, ts) DO NOTHING
      RETURNING event_id, ts
    `,
  );

  const stored = new Set(returned.map((r) => eventKey(r.event_id, r.ts)));

  return {
    accepted: returned.length,
    acceptedEvents: events.filter((e) => stored.has(eventKey(e.event_id, e.ts))),
    deduped: batch.length - returned.length,
    unknownModels,
  };
}
