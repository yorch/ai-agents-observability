import type { PrismaClient } from '@ai-agents-observability/db';
import { computePRRollup, Prisma } from '@ai-agents-observability/db';
import type { PriceTable } from '@ai-agents-observability/schemas';
import { type S3Client, S3ServiceException } from '@aws-sdk/client-s3';
import type { Logger } from 'pino';

import {
  type EventRef,
  groupMessages,
  type MessageGroup,
  missingFirstRows,
  planSessionRepair,
  rowKey,
  type SessionPlan,
  type SessionTotals,
  type StoredEvent,
} from '../lib/claude-usage-repair';
import { type EventChunk, listEventChunks, recompressChunks } from '../lib/hypertable-chunks';
import type { PriceTableRegistry } from '../lib/price-tables';
import { readTranscriptLines } from '../lib/read-transcript';
import { withJobRun } from './job-run';
import { refreshCaggs } from './refresh-caggs';

/**
 * Repairs Claude Code history that was billed once per transcript line instead of once per
 * API message (what and why: `lib/claude-usage-repair.ts`; for operators:
 * `docs/runbooks/repair-claude-usage.md`).
 *
 * Operator-triggered only, and two names like `reprice-events`: `repair-claude-usage`
 * reports, `repair-claude-usage-apply` writes.
 *
 * Each session is one transaction: its events, tool links, attribution, session totals and
 * PR rollups move together or not at all. That is what makes an interrupted run safe to
 * start again: a repaired session has no surplus rows left, so it is passed over. The
 * archived transcript is the only evidence of which rows belong together, so a session
 * without a readable one is reported and never guessed at.
 */

type Db = PrismaClient;
type Tx = Prisma.TransactionClient;

type Candidate = {
  cost_usd: string;
  first_ts: Date;
  last_ts: Date;
  session_id: string;
  transcript_s3_key: string | null;
} & Record<'cache_creation' | 'cache_read' | 'input' | 'output', string>;

/** Rows per statement. Bounds the statement, not the session. */
const WRITE_BATCH = 500;
/** A very long session rewrites tens of thousands of rows. */
const TX_OPTIONS = { maxWait: 30_000, timeout: 10 * 60_000 };

function batches<T>(items: T[]): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += WRITE_BATCH) {
    out.push(items.slice(i, i + WRITE_BATCH));
  }
  return out;
}

/** Claude Code sessions with any token usage, oldest first. */
async function findCandidates(db: Db): Promise<Candidate[]> {
  // run-kind-exempt: repairs a wrong stored number on the row; a CI or eval session was
  // counted wrongly in the same way.
  return db.$queryRaw<Candidate[]>(Prisma.sql`
    SELECT
      s.session_id::text       AS session_id,
      s.transcript_s3_key,
      e.first_ts, e.last_ts,
      s.total_cost_usd::text       AS cost_usd,
      s.total_input_tokens::text   AS input,
      s.total_output_tokens::text  AS output,
      s.total_cache_read::text     AS cache_read,
      s.total_cache_creation::text AS cache_creation
    FROM sessions s
    JOIN (
      SELECT session_id, MIN(ts) AS first_ts, MAX(ts) AS last_ts
      -- run-kind-exempt: as above.
      FROM events
      WHERE agent_type = 'CLAUDE_CODE'
      GROUP BY session_id
      HAVING COUNT(input_tokens) > 0
    ) e ON e.session_id = s.session_id
    WHERE s.agent_type = 'CLAUDE_CODE'
    ORDER BY e.first_ts, s.session_id
  `);
}

function storedTotals(c: Candidate): SessionTotals {
  return {
    cache_creation_tokens: Number(c.cache_creation),
    cache_read_tokens: Number(c.cache_read),
    costUsd: Number(c.cost_usd),
    input_tokens: Number(c.input),
    output_tokens: Number(c.output),
  };
}

async function planSession(
  db: Tx,
  candidate: Candidate,
  groups: MessageGroup[],
  priceTable: PriceTable,
): Promise<SessionPlan> {
  // run-kind-exempt: one session's own rows, whatever kind of run it was.
  const rows = await db.$queryRaw<StoredEvent[]>(Prisma.sql`
    SELECT
      event_id::text AS event_id, ts, agent_type, event_type, turn_number,
      parent_event_id::text AS parent_event_id, tool_output_bytes, model,
      input_tokens, output_tokens, cache_read_tokens, cache_creation_tokens,
      cost_usd::text            AS cost_usd,
      attributed_cost_usd::text AS attributed_cost_usd,
      downstream_cost_usd::text AS downstream_cost_usd,
      CASE WHEN event_type = 'Stop' THEN metadata END AS metadata
    FROM events
    WHERE session_id = ${candidate.session_id}::uuid
      AND ts >= ${candidate.first_ts}
      AND ts <= ${candidate.last_ts}
    ORDER BY ts, event_id
  `);
  const held = new Set<string>();
  for (const batch of batches(missingFirstRows(groups, rows))) {
    // run-kind-exempt: asks whether an id is taken, by any row at all.
    const taken = await db.$queryRaw<{ event_id: string; ts: Date }[]>(Prisma.sql`
      SELECT event_id::text AS event_id, ts
      FROM events
      WHERE (event_id, ts) IN (${refs(batch)})
        AND ${tsBetween(batch)}
    `);
    for (const row of taken) {
      held.add(rowKey(row.event_id, row.ts));
    }
  }
  return planSessionRepair(groups, rows, priceTable, held);
}

const refs = (rows: EventRef[]): Prisma.Sql =>
  Prisma.join(rows.map((r) => Prisma.sql`(${r.eventId}::uuid, ${r.ts}::timestamptz)`));

/** A literal range on the partitioning column, which is what lets Timescale skip chunks. */
function tsBetween(rows: { ts: Date }[]): Prisma.Sql {
  const times = rows.map((r) => r.ts.getTime());
  const min = times.reduce((a, b) => Math.min(a, b));
  const max = times.reduce((a, b) => Math.max(a, b));
  return Prisma.sql`ts >= ${new Date(min)} AND ts <= ${new Date(max)}`;
}

/** Something else changed the session under us: roll back, and let the next run look again. */
function expectRows(actual: number, expected: number, what: string): void {
  if (actual !== expected) {
    throw new Error(`${what}: ${actual} rows changed, expected ${expected}`);
  }
}

async function writePlan(tx: Tx, sessionId: string, plan: SessionPlan): Promise<void> {
  for (const { from, to } of plan.copies) {
    const id = JSON.stringify({ event_id: to.eventId, ts: to.ts.toISOString() });
    // Every column comes along, including ones added after this was written.
    // run-kind-exempt: moves one row to its right id.
    const n = await tx.$executeRaw(Prisma.sql`
      INSERT INTO events
      SELECT (jsonb_populate_record(NULL::events, to_jsonb(e) || ${id}::jsonb)).*
      FROM events e
      WHERE e.session_id = ${sessionId}::uuid
        AND e.event_id = ${from.eventId}::uuid
        AND e.ts = ${from.ts}
    `);
    expectRows(n, 1, 'copy');
  }

  for (const batch of batches(plan.deletes)) {
    // run-kind-exempt: deletes rows named by id.
    const n = await tx.$executeRaw(Prisma.sql`
      DELETE FROM events
      WHERE session_id = ${sessionId}::uuid
        AND (event_id, ts) IN (${refs(batch)})
        AND ${tsBetween(batch)}
    `);
    expectRows(n, batch.length, 'delete');
  }

  for (const batch of batches(plan.updates)) {
    const values = Prisma.join(
      batch.map(
        (r) => Prisma.sql`(
          ${r.event_id}::uuid, ${r.ts}::timestamptz,
          ${r.turn_number}::int, ${r.parent_event_id}::uuid, ${r.model}::text,
          ${r.input_tokens}::int, ${r.output_tokens}::int,
          ${r.cache_read_tokens}::int, ${r.cache_creation_tokens}::int,
          ${r.cost_usd}::numeric, ${r.attributed_cost_usd}::numeric,
          ${r.downstream_cost_usd}::numeric,
          ${r.metadata === null ? null : JSON.stringify(r.metadata)}::jsonb
        )`,
      ),
    );
    // run-kind-exempt: rewrites rows named by id.
    const n = await tx.$executeRaw(Prisma.sql`
      UPDATE events e
      SET turn_number           = v.turn_number,
          parent_event_id       = v.parent_event_id,
          model                 = v.model,
          input_tokens          = v.input_tokens,
          output_tokens         = v.output_tokens,
          cache_read_tokens     = v.cache_read_tokens,
          cache_creation_tokens = v.cache_creation_tokens,
          cost_usd              = v.cost_usd,
          attributed_cost_usd   = v.attributed_cost_usd,
          downstream_cost_usd   = v.downstream_cost_usd,
          -- Only read for a Stop, so NULL here means "was not read", not "is empty".
          metadata              = COALESCE(v.metadata, e.metadata)
      FROM (VALUES ${values}) AS v (
        event_id, at, turn_number, parent_event_id, model,
        input_tokens, output_tokens, cache_read_tokens, cache_creation_tokens,
        cost_usd, attributed_cost_usd, downstream_cost_usd, metadata
      )
      WHERE e.session_id = ${sessionId}::uuid
        AND e.event_id = v.event_id
        AND e.ts = v.at
        AND ${tsBetween(batch)}
    `);
    expectRows(n, batch.length, 'update');
  }

  // Recomputed, not decremented, like reprice-events. The caller holds the session row's
  // lock, so a batch ingest is storing right now adds its own share after we commit.
  // run-kind-exempt: must sum exactly the rows ingest accumulated, whatever the run kind.
  await tx.$executeRaw(Prisma.sql`
    UPDATE sessions s
    SET total_cost_usd       = a.cost,
        total_input_tokens   = a.input,
        total_output_tokens  = a.output,
        total_cache_read     = a.cache_read,
        total_cache_creation = a.cache_creation,
        -- The main agent's first model, as ingest means it. A subagent's turn (agent_id)
        -- may have arrived first and set its own.
        primary_model        = COALESCE(a.main_model, s.primary_model)
    FROM (
      SELECT COALESCE(SUM(cost_usd), 0)              AS cost,
             COALESCE(SUM(input_tokens), 0)          AS input,
             COALESCE(SUM(output_tokens), 0)         AS output,
             COALESCE(SUM(cache_read_tokens), 0)     AS cache_read,
             COALESCE(SUM(cache_creation_tokens), 0) AS cache_creation,
             (ARRAY_AGG(model ORDER BY ts) FILTER (
               WHERE event_type = 'Stop' AND model IS NOT NULL
                 AND NOT COALESCE(metadata ? 'agent_id', false)
             ))[1]                                   AS main_model
      -- run-kind-exempt: as above.
      FROM events
      WHERE session_id = ${sessionId}::uuid
    ) a
    WHERE s.session_id = ${sessionId}::uuid
  `);

  // Only rollups that exist: one is created at merge, and not by this job.
  const rollups = await tx.$queryRaw<{ pr_number: number; repo_id: string }[]>(Prisma.sql`
    SELECT r.repo_id::text AS repo_id, r.pr_number
    FROM session_pr_links l
    JOIN pr_rollups r ON r.repo_id = l.repo_id AND r.pr_number = l.pr_number
    WHERE l.session_id = ${sessionId}::uuid
    ORDER BY 1, 2
  `);
  for (const pr of rollups) {
    await computePRRollup(tx, pr.repo_id, pr.pr_number);
  }
}

/** Plans again under the session's lock, since the first look was unlocked, and writes. */
async function repairSession(
  db: Db,
  candidate: Candidate,
  groups: MessageGroup[],
  priceTable: PriceTable,
): Promise<SessionPlan> {
  return db.$transaction(async (tx) => {
    // run-kind-exempt: locks one session row by id.
    await tx.$queryRaw`
      SELECT 1 AS locked FROM sessions
      WHERE session_id = ${candidate.session_id}::uuid FOR UPDATE
    `;
    const plan = await planSession(tx, candidate, groups, priceTable);
    if (isNeeded(plan)) {
      await writePlan(tx, candidate.session_id, plan);
    }
    return plan;
  }, TX_OPTIONS);
}

const isNeeded = (plan: SessionPlan): boolean => plan.deletes.length > 0 || plan.updates.length > 0;

/** Null when there is no such object or it cannot be decompressed. */
async function readGroups(
  s3: S3Client,
  bucket: string,
  key: string,
  logger: Logger | undefined,
): Promise<MessageGroup[] | null> {
  try {
    const lines = await readTranscriptLines(s3, bucket, key, logger);
    return lines && groupMessages(lines);
  } catch (err) {
    if (err instanceof S3ServiceException && err.name === 'NoSuchKey') {
      return null;
    }
    throw err;
  }
}

function emptyTotals(): SessionTotals {
  return {
    cache_creation_tokens: 0,
    cache_read_tokens: 0,
    costUsd: 0,
    input_tokens: 0,
    output_tokens: 0,
  };
}

function add(sum: SessionTotals, more: SessionTotals): void {
  for (const key of Object.keys(sum) as (keyof SessionTotals)[]) {
    sum[key] += more[key];
  }
  sum.costUsd = Math.round(sum.costUsd * 1e6) / 1e6;
}

export type RepairReport = {
  /** Totals of all scanned sessions, as the dashboards show them. */
  after: SessionTotals;
  alreadyRight: number;
  before: SessionTotals;
  failed: number;
  noTranscript: number;
  /** Sessions a report found to repair, or an apply repaired. */
  repairable: number;
  scanned: number;
  /** Missing from the object store, damaged, or holding none of the session's usage rows. */
  unusableTranscript: number;
};

export async function repairClaudeUsage(
  db: Db,
  s3: S3Client,
  bucket: string,
  priceTables: PriceTableRegistry,
  opts: { apply: boolean; logger?: Logger | undefined },
): Promise<RepairReport> {
  const { apply, logger } = opts;
  const priceTable = priceTables.resolve('CLAUDE_CODE');
  const report: RepairReport = {
    after: emptyTotals(),
    alreadyRight: 0,
    before: emptyTotals(),
    failed: 0,
    noTranscript: 0,
    repairable: 0,
    scanned: 0,
    unusableTranscript: 0,
  };
  const chunks = apply ? await listEventChunks(db) : [];
  const touched = new Set<EventChunk>();

  try {
    for (const candidate of await findCandidates(db)) {
      const before = storedTotals(candidate);
      const sessionId = candidate.session_id;
      let after = before;
      report.scanned += 1;
      try {
        const key = candidate.transcript_s3_key;
        const groups = key ? await readGroups(s3, bucket, key, logger) : null;
        let plan = groups && (await planSession(db, candidate, groups, priceTable));
        if (apply && groups && plan && isNeeded(plan)) {
          plan = await repairSession(db, candidate, groups, priceTable);
          for (const { ts } of [
            ...plan.deletes,
            ...plan.copies.map((c) => c.to),
            ...plan.updates,
          ]) {
            const chunk = chunks.find((c) => ts >= c.rangeStart && ts < c.rangeEnd);
            if (chunk) {
              touched.add(chunk);
            }
          }
        }

        if (!key) {
          report.noTranscript += 1;
          logger?.warn(
            { costUsd: before.costUsd, sessionId },
            'repair-claude-usage: no transcript, left as is',
          );
        } else if (!plan || (plan.matched === 0 && plan.unmatched > 0)) {
          report.unusableTranscript += 1;
          logger?.warn(
            { costUsd: before.costUsd, sessionId },
            'repair-claude-usage: transcript unusable, left as is',
          );
        } else if (isNeeded(plan)) {
          after = plan.after;
          report.repairable += 1;
          logger?.info(
            {
              after,
              before,
              sessionId,
              surplusRows: plan.deletes.length - plan.copies.length,
              unmatchedRows: plan.unmatched,
            },
            apply ? 'repair-claude-usage: repaired' : 'repair-claude-usage: would repair',
          );
        } else {
          report.alreadyRight += 1;
          if (plan.unmatched > 0) {
            logger?.warn(
              { sessionId, unmatchedRows: plan.unmatched },
              'repair-claude-usage: some usage rows are not in the transcript, left as is',
            );
          }
        }
      } catch (err) {
        report.failed += 1;
        logger?.error({ err, sessionId }, 'repair-claude-usage: session failed, left as is');
      }
      add(report.before, before);
      add(report.after, after);
    }
  } finally {
    await recompressChunks(db, touched);
  }

  if (apply) {
    // Always, and over all history: an earlier run that was cut off may have repaired
    // sessions without getting here. Untouched buckets cost nothing.
    await refreshCaggs(db, logger);
  }
  logger?.info(
    { ...report },
    apply
      ? 'repair-claude-usage: applied'
      : 'repair-claude-usage: dry run complete — trigger repair-claude-usage-apply to write',
  );
  return report;
}

/** The report in a few words, for /admin/jobs. */
export function repairSummary(r: RepairReport, apply: boolean): string {
  const cost = `$${r.before.costUsd.toFixed(2)} to $${r.after.costUsd.toFixed(2)}`;
  const unread = r.noTranscript + r.unusableTranscript;
  return [
    `Checked ${r.scanned} sessions.`,
    r.repairable === 0
      ? 'None left to repair.'
      : apply
        ? `Repaired ${r.repairable}. Total cost went from ${cost}.`
        : `${r.repairable} counted usage more than once. A repair takes the total cost from ${cost}.`,
    ...(unread > 0 ? [`${unread} have no usable transcript and stay as they are.`] : []),
  ].join(' ');
}

export async function runRepairClaudeUsage(
  db: Db,
  s3: S3Client,
  bucket: string,
  priceTables: PriceTableRegistry,
  opts: { apply?: boolean; logger?: Logger | undefined } = {},
): Promise<void> {
  const apply = opts.apply === true;
  const jobName = apply ? 'repair-claude-usage-apply' : 'repair-claude-usage';
  await withJobRun(db, jobName, opts.logger, async () => {
    const report = await repairClaudeUsage(db, s3, bucket, priceTables, {
      apply,
      logger: opts.logger,
    });
    if (report.failed > 0) {
      throw new Error(
        `${report.failed} session(s) failed and were left as they were; run it again`,
      );
    }
    return { summary: repairSummary(report, apply) };
  });
}
