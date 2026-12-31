import { findRepoByName, getJiraProjectAllowlist } from '@ai-agents-observability/db';
import type { Event } from '@ai-agents-observability/schemas';
import {
  EventSchema,
  EventsBatchEnvelopeSchema,
  SessionContextSchema,
} from '@ai-agents-observability/schemas';
import { zValidator } from '@hono/zod-validator';
import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import type { Logger } from 'pino';

import { verifyIdentityClaim } from '../lib/identity';
import { insertEventsBatch } from '../lib/insert-events';
import {
  eventsIngestedTotal,
  sessionIdCollisionsTotal,
  unknownModelEventsTotal,
} from '../lib/metrics';
import type { PriceTableRegistry } from '../lib/price-tables';
import { linkSessionToPR } from '../lib/session-pr-link';
import { resolveSessionIds, SessionOwnerRaceError } from '../lib/session-scope';
import { isStorableEvent, toStorableJson } from '../lib/storable-event';
import { upsertSessions } from '../lib/upsert-session';
import type { AppEnv, EventsDb } from '../types';

// A full 500-event batch (each event carrying tool + llm + metadata blocks) can
// plausibly exceed 1 MB, which would 413 a legitimate max batch before the
// 500-count check runs. 8 MB keeps headroom over the worst-case batch while
// still bounding memory per request.
const MAX_BODY_BYTES = 8 * 1_048_576; // 8 MB

function parseEvent(raw: unknown): Event | null {
  let storable: unknown;
  try {
    storable = toStorableJson(raw);
  } catch {
    return null;
  }
  const parsed = EventSchema.safeParse(storable);
  if (!parsed.success || !isStorableEvent(parsed.data)) {
    return null;
  }
  // The schema accepts either case, but Postgres returns uuids in lower case, and ids are
  // compared as strings from here on.
  return {
    ...parsed.data,
    event_id: parsed.data.event_id.toLowerCase(),
    session_id: parsed.data.session_id.toLowerCase(),
  };
}

export function eventsRouter(
  db: EventsDb,
  priceTables: PriceTableRegistry,
  logger: Logger,
  // Operator-configured Jira project codes (JIRA_PROJECT_KEYS), unioned with
  // synced jira_issues project keys to constrain session key extraction.
  jiraProjectKeys: readonly string[] = [],
): Hono<AppEnv> {
  const router = new Hono<AppEnv>();

  router.post(
    '/',
    bodyLimit({
      maxSize: MAX_BODY_BYTES,
      onError: (c) => {
        logger.warn(
          { reqId: c.get('requestId'), size_limit_bytes: MAX_BODY_BYTES },
          'ingest.events.body_too_large',
        );
        return c.json({ error: 'Request body too large' }, 413);
      },
    }),
    // Validate the envelope structure (and the fallback session_context) up
    // front, but leave the events array unparsed — each event is validated
    // individually below so one malformed event can't reject the whole batch.
    zValidator('json', EventsBatchEnvelopeSchema, (result, c) => {
      if (!result.success) {
        return c.json({ error: 'Validation error', issues: result.error.issues }, 400);
      }
      return;
    }),
    async (c) => {
      const envelope = c.req.valid('json');

      if (envelope.events.length > 500) {
        logger.warn(
          { batch_size: envelope.events.length, reqId: c.get('requestId') },
          'ingest.events.batch_too_large',
        );
        return c.json({ error: 'Batch exceeds 500 events' }, 413);
      }

      // Tolerant per-event validation: keep the valid events, drop + count the
      // rejected ones. Dropping invalid events is correct (a retry would replay
      // the same bad data); the flusher deletes the rows on our 202.
      const events: Event[] = [];
      let rejected = 0;
      for (const raw of envelope.events) {
        const event = parseEvent(raw);
        if (event) {
          events.push(event);
        } else {
          rejected += 1;
        }
      }
      if (rejected > 0) {
        logger.warn(
          { rejected, reqId: c.get('requestId'), total: envelope.events.length },
          'ingest.events.rejected_invalid',
        );
      }

      const batch = {
        events,
        session_context: SessionContextSchema.parse(toStorableJson(envelope.session_context)),
      };

      const userId = verifyIdentityClaim(c, batch.events[0]?.user_id_claim, logger);

      // Upsert every distinct (owner, repo) we see across events. A batch can
      // legitimately span repos when the hook flushes a queue mid-cwd-change.
      const repoKeys = new Set<string>();
      for (const ev of batch.events) {
        const git = ev.session_context.git;
        if (git?.owner && git?.repo) {
          repoKeys.add(`${git.owner}/${git.repo}`);
        }
      }
      const topGit = batch.session_context.git;
      if (topGit?.owner && topGit?.repo) {
        repoKeys.add(`${topGit.owner}/${topGit.repo}`);
      }
      const repoIdByKey = new Map<string, string>();
      for (const key of repoKeys) {
        // A GitHub owner has no slash, so everything after the first one is the name.
        // split('/', 2) DROPPED the rest, and a nested path lost its tail.
        const slash = key.indexOf('/');
        const owner = key.slice(0, slash);
        const name = key.slice(slash + 1);
        // GitHub names ignore case and git keeps the case of the clone URL, so look
        // for an existing row that way before creating one.
        const row =
          (await findRepoByName(db, owner, name)) ??
          (await db.repo.upsert({
            create: { githubName: name, githubOwner: owner },
            update: {},
            where: { githubOwner_githubName: { githubName: name, githubOwner: owner } },
          }));
        repoIdByKey.set(key, row.id);
      }

      // Resolve hook-reported team names to synced Team rows so sessions carry a
      // real team_id FK, not just the denormalized github_team string. The hook
      // sends the team *name* (not the org-qualified slug); only unambiguous
      // names resolve — a name shared by several teams stays unresolved.
      const teamNames = new Set<string>();
      for (const ev of batch.events) {
        const team = ev.session_context.git?.team;
        if (team) {
          teamNames.add(team);
        }
      }
      if (topGit?.team) {
        teamNames.add(topGit.team);
      }
      const teamIdByName = new Map<string, string>();
      if (teamNames.size > 0) {
        const teams = await db.team.findMany({
          select: { id: true, name: true },
          where: { name: { in: [...teamNames] } },
        });
        const ambiguous = new Set<string>();
        for (const t of teams) {
          if (teamIdByName.has(t.name)) {
            ambiguous.add(t.name);
          } else {
            teamIdByName.set(t.name, t.id);
          }
        }
        for (const name of ambiguous) {
          teamIdByName.delete(name);
        }
      }

      // Project-key allowlist for session jira_key extraction (cached 5 min in
      // packages/db; falls back to accept-all when no keys are known yet).
      const jiraProjectAllowlist = await getJiraProjectAllowlist(db, jiraProjectKeys);

      const reqId = c.get('requestId');
      const start = Date.now();

      // Insert events and aggregate sessions atomically. If aggregation fails
      // after the events commit, a retry would replay the same event_ids — but
      // ON CONFLICT DO NOTHING swallows them, leaving acceptedEvents empty and
      // the session aggregate never updated (permanent, unrecoverable drift). A
      // single transaction makes the retry re-insert AND re-aggregate together.
      const store = () =>
        db.$transaction(
          async (tx) => {
            // Rewrite ids another user already holds BEFORE anything is stored, so
            // events, session row, PR links and turn linkage all agree on one id.
            const idMap = await resolveSessionIds(
              tx,
              userId,
              new Set(batch.events.map((e) => e.session_id)),
            );
            const ownEvents = batch.events.map((e) => ({
              ...e,
              session_id: idMap.get(e.session_id) ?? e.session_id,
            }));
            const collisions = [...idMap].filter(([sent, stored]) => sent !== stored).length;

            const insertedTx = await insertEventsBatch(tx, ownEvents, userId, priceTables);

            // Only feed newly-inserted events into the per-session accumulator.
            const acceptedEventsTx = insertedTx.acceptedEvents;
            const aggregatedTx = await upsertSessions(
              tx,
              acceptedEventsTx,
              userId,
              repoIdByKey,
              priceTables,
              topGit,
              teamIdByName,
              jiraProjectAllowlist,
            );
            return {
              acceptedEvents: acceptedEventsTx,
              aggregated: aggregatedTx,
              collisions,
              inserted: insertedTx,
            };
          },
          // A full 500-event batch (multi-row INSERT + per-session UPSERTs) can
          // exceed Prisma's 5s default interactive-transaction timeout under load;
          // raise it so a heavy-but-healthy batch isn't rolled back and retried whole.
          { maxWait: 5_000, timeout: 30_000 },
        );
      const { acceptedEvents, inserted, aggregated, collisions } = await store().catch((err) => {
        if (err instanceof SessionOwnerRaceError) {
          return store();
        }
        throw err;
      });

      if (collisions > 0) {
        sessionIdCollisionsTotal.inc(collisions);
        logger.warn({ collisions, reqId, userId }, 'ingest.events.session_id_collision');
      }

      // Increment Prometheus counter for each accepted event, labelled by agent type.
      if (inserted.accepted > 0) {
        const agentType = batch.events[0]?.agent_type ?? 'CLAUDE_CODE';
        eventsIngestedTotal.inc({ agent_type: agentType }, inserted.accepted);
      }

      if (inserted.unknownModels.size > 0) {
        unknownModelEventsTotal.inc(inserted.unknownModels.size);
        logger.warn(
          { models: [...inserted.unknownModels], reqId },
          'ingest.events.unknown_model_zero_cost',
        );
      }

      // Best-effort session→PR linking (P2-004). Fire-and-forget; errors don't fail the request.
      Promise.allSettled(
        acceptedEvents
          .filter((e) => e.session_context.git?.pr_number != null)
          .map((e) => {
            const git = e.session_context.git;
            if (!git?.owner || !git.repo || git.pr_number == null) {
              return Promise.resolve();
            }
            const key = `${git.owner}/${git.repo}`;
            const repoId = repoIdByKey.get(key);
            if (!repoId) {
              return Promise.resolve();
            }
            return linkSessionToPR(db, e.session_id, repoId, git.pr_number);
          }),
      ).then((results) => {
        const failures = results.filter((r) => r.status === 'rejected');
        if (failures.length > 0) {
          logger.debug({ count: failures.length, reqId }, 'ingest.events.pr_link_failed');
        }
      });

      logger.info(
        {
          accepted: inserted.accepted,
          deduped: inserted.deduped,
          duration_ms: Date.now() - start,
          rejected,
          reqId,
          sessions_touched: aggregated.sessionsTouched,
          total: envelope.events.length,
        },
        'ingest.events.accepted',
      );

      return c.json(
        {
          accepted: inserted.accepted,
          deduped: inserted.deduped,
          rejected,
          request_id: reqId,
          sessions_touched: aggregated.sessionsTouched,
        },
        202,
      );
    },
  );

  return router;
}
