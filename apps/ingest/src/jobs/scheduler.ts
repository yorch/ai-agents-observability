import type { PrismaClient } from '@ai-agents-observability/db';
import { CONFIGURABLE_JOBS, MAINTENANCE_JOBS } from '@ai-agents-observability/schemas';
import type { S3Client } from '@aws-sdk/client-s3';
import type { Logger } from 'pino';

import type { JudgeModelClient } from '../lib/judge-client';
import type { EmailConfig } from '../lib/notify/email';
import type { PriceTableRegistry } from '../lib/price-tables';
import type { SseRequest } from '../lib/s3';
import { runBackfillRedaction } from './backfill-redaction';
import { runBackfillSessionEnds } from './backfill-session-ends';
import { runComputeCostAttribution } from './compute-cost-attribution';
import {
  runComputeEffectiveness,
  runComputeEffectivenessBackfill,
  runRescoreEffectiveness,
} from './compute-effectiveness';
import { runComputeSubjectScores } from './compute-subject-scores';
import { runComputeTrajectoryScores, runRescoreTrajectory } from './compute-trajectory-scores';
import { runEvaluateAlerts } from './evaluate-alerts';
import { runIndexTranscripts } from './index-transcripts';
import { withJobRun } from './job-run';
import { type JudgeRunConfig, runJudgeSessions } from './judge-sessions';
import { runLinkTurnEvents } from './link-turn-events';
import { type BillingSource, NullBillingSource, runReconcileCost } from './reconcile-cost';
import { runRefreshCaggs } from './refresh-caggs';
import { runRepairClaudeUsage } from './repair-claude-usage';
import { runRepriceEvents } from './reprice-events';
import { runDeletions } from './run-deletions';
import { runSendReportDigest } from './send-report-digest';
import { runSweepAbandoned } from './sweep-abandoned';
import { runSweepAuthTokens } from './sweep-auth-tokens';
import { runSweepRetention } from './sweep-retention';
import { runSweepScratch } from './sweep-scratch';
import { runSweepStaleHosts } from './sweep-stale-hosts';
import { type JiraSyncConfig, runSyncJira } from './sync-jira';
import { runSyncTeams } from './sync-teams';

export type SchedulerDeps = {
  appBaseUrl?: string;
  // Vendor-cost source for reconcile-cost. Undefined → NullBillingSource (the
  // job runs but records no drift). index.ts composes one from whichever vendor
  // credentials are configured — AnthropicBillingSource (ANTHROPIC_ADMIN_KEY)
  // and GitHubBillingSource (GITHUB_BILLING_TOKEN + GITHUB_BILLING_SCOPE).
  billingSource?: BillingSource;
  billingReconciliationEnabled?: boolean;
  bucket: string;
  db: PrismaClient;
  // SMTP config for the email alert channel (P9-002). Undefined when SMTP is not
  // configured — email alerts then fail loud rather than delivering silently.
  emailConfig?: EmailConfig;
  /** Limits team sync to one GitHub organisation (GITHUB_ALLOWED_ORG). */
  githubAllowedOrg?: string;
  githubSyncToken?: string;
  // Jira issue-metadata sync (env-gated like reconcile-cost) — undefined when
  // JIRA_BASE_URL / JIRA_API_TOKEN are not configured.
  jiraConfig?: JiraSyncConfig;
  // LLM-as-judge (P13-009) — undefined unless BOTH a judge API key and an
  // operator user id are configured *and* the configured model has a registered
  // revision. Undefined means the scheduled entry no-ops with a warning; there
  // is no half-configured state in which the judge reads a transcript.
  judge?: { client: JudgeModelClient; config: JudgeRunConfig };
  logger?: Logger;
  orgMaxRetentionDays: number;
  // Price tables for reprice-events. Undefined → the reprice jobs no-op with a
  // warning rather than rewriting cost against a table that was never wired.
  priceTables?: PriceTableRegistry;
  s3: S3Client;
  // Encryption requested for objects a job writes; undefined when not configured.
  sse?: SseRequest;
  transcriptRetentionDays: number;
};

export type SchedulerHandle = {
  /** Stops dispatching and waits up to `graceMs` for running jobs; false if some remain. */
  stop: (graceMs: number) => Promise<boolean>;
};

// All job names accepted by the manual-trigger endpoint. sync-jira is included
// so an operator can trigger a first sync right after configuring credentials —
// it fails with what to set when Jira is not configured.
//
// The two reprice-events names are one job behind a safety interlock: the bare
// name only reports, `-apply` writes. The trigger endpoint takes no body, so a
// flag would have had nowhere to live — and repricing history by default is not
// a mistake worth making available. repair-claude-usage is split the same way.
const ALL_KNOWN_JOBS = new Set<string>([
  'sync-teams',
  'sync-jira',
  'sweep-abandoned',
  'sweep-auth-tokens',
  'sweep-scratch',
  'sweep-stale-hosts',
  'run-deletions',
  ...MAINTENANCE_JOBS,
  ...CONFIGURABLE_JOBS,
]);

export function isKnownJob(name: string): boolean {
  return ALL_KNOWN_JOBS.has(name);
}

// Membership lookup for the manual-trigger guard below. `enabled` means
// "the operator left this cadence switched on" for exactly these names.
export const CONFIGURABLE_JOB_NAMES: ReadonlySet<string> = new Set<string>(CONFIGURABLE_JOBS);

/** The most recent moment, at or before `now`, a daily job was due. */
export function lastDueAt(now: Date, hourUtc: number, minuteUtc: number): Date {
  const due = new Date(now);
  due.setUTCHours(hourUtc, minuteUtc, 0, 0);
  if (due > now) {
    due.setUTCDate(due.getUTCDate() - 1);
  }
  return due;
}

/**
 * Closes `job_runs` rows left `running` by a process that died mid-job. The advisory lock
 * a live run holds is what tells the two apart: if it can be taken, nobody is running.
 */
export async function closeInterruptedRuns(
  db: Pick<PrismaClient, '$executeRaw'>,
  logger?: Logger,
): Promise<void> {
  const count = await db.$executeRaw`
    WITH idle AS MATERIALIZED (
      SELECT job_name
      FROM (SELECT DISTINCT job_name FROM job_runs WHERE status = 'running') r
      WHERE pg_try_advisory_xact_lock(hashtext('job:' || job_name))
    )
    UPDATE job_runs
    SET status = 'error', finished_at = NOW(), error_text = 'interrupted: ingest stopped mid-run'
    WHERE status = 'running' AND job_name IN (SELECT job_name FROM idle)
  `;
  if (count > 0) {
    logger?.warn({ count }, 'Scheduler: closed job runs interrupted by a restart');
  }
}

/** Records an asked-for run that cannot happen, so /admin/jobs says why instead of nothing. */
async function cannotRun(
  db: PrismaClient,
  jobName: string,
  logger: Logger | undefined,
  reason: string,
): Promise<void> {
  await withJobRun(db, jobName, logger, async () => {
    throw new Error(reason);
  });
}

/**
 * Dispatch a named job using the full deps context. `scheduled` marks a run started by its
 * `job_config` cadence rather than by a person.
 */
export async function triggerJob(
  deps: SchedulerDeps,
  jobName: string,
  opts: { scheduled?: boolean } = {},
): Promise<void> {
  const {
    appBaseUrl,
    billingSource,
    bucket,
    db,
    emailConfig,
    githubAllowedOrg,
    githubSyncToken,
    jiraConfig,
    judge,
    logger,
    orgMaxRetentionDays,
    priceTables,
    s3,
    sse,
    transcriptRetentionDays,
  } = deps;
  switch (jobName) {
    case 'sync-teams':
      await runSyncTeams(db, githubSyncToken, githubAllowedOrg, logger);
      break;
    // Gated Jira issue-metadata sync — no-ops unless Jira credentials are configured.
    case 'sync-jira':
      if (jiraConfig) {
        await runSyncJira(db, jiraConfig, logger);
      } else {
        await cannotRun(
          db,
          jobName,
          logger,
          'Jira is not configured. Set JIRA_BASE_URL and JIRA_API_TOKEN on the ingest service, then restart it.',
        );
      }
      break;
    case 'sweep-abandoned':
      await runSweepAbandoned(db, logger);
      break;
    case 'sweep-auth-tokens':
      await runSweepAuthTokens(db, logger);
      break;
    case 'sweep-stale-hosts':
      await runSweepStaleHosts(db, logger);
      break;
    case 'send-report-digest':
      await runSendReportDigest(db, logger, appBaseUrl, emailConfig, opts);
      break;
    case 'sweep-scratch':
      await runSweepScratch(logger);
      break;
    // Re-materializes the three continuous aggregates over all of history. The
    // policy on each only covers the trailing 32 days, so imported (historically
    // timestamped) events are otherwise never materialized and never surface on
    // any cagg-backed dashboard. Cheap when there is nothing to do.
    case 'refresh-caggs':
      await runRefreshCaggs(db as Parameters<typeof runRefreshCaggs>[0], logger);
      break;
    case 'run-deletions':
      await runDeletions(db, s3, bucket, logger, sse);
      break;
    case 'sweep-retention':
      await runSweepRetention(db, s3, bucket, transcriptRetentionDays, orgMaxRetentionDays, logger);
      break;
    case 'index-transcripts':
      await runIndexTranscripts(
        db as Parameters<typeof runIndexTranscripts>[0],
        s3,
        bucket,
        logger,
      );
      break;
    case 'compute-effectiveness':
      await runComputeEffectiveness(db as Parameters<typeof runComputeEffectiveness>[0], logger);
      break;
    // Deterministic trajectory scorers (P13-003). Writes `scores` rows only —
    // nothing here is surfaced on a dashboard until P13-007 says whether these
    // numbers predict anything.
    case 'compute-trajectory-scores':
      await runComputeTrajectoryScores(
        db as Parameters<typeof runComputeTrajectoryScores>[0],
        logger,
      );
      break;
    // Live turn linkage (P14-006): joins live tool events to the assistant turn
    // that issued them on `(session_id, tool_use_id)`, the natural key both the
    // hook payload and the transcript spell identically. Writes `turn_number`
    // and `parent_event_id` and nothing else, only ever onto rows where they are
    // NULL — so an imported session's captured linkage is never overwritten.
    // Needs no price-table registry: it moves no money, it only says which turn
    // a call belongs to.
    case 'link-turn-events':
      await runLinkTurnEvents(db as Parameters<typeof runLinkTurnEvents>[0], { logger });
      break;
    // Turn-linked cost attribution (P14-004): redistributes each assistant
    // turn's cost onto the tool calls that turn issued, and the following turn's
    // input-side cost onto the tool outputs that inflated it. Writes two columns
    // on `events` and nothing else — the session/PR/cagg cost chain is
    // deliberately untouched. Gated on the price-table registry for the same
    // reason reprice-events is: the downstream half prices tokens.
    case 'compute-cost-attribution':
      if (!priceTables) {
        logger?.warn(
          { jobName },
          'compute-cost-attribution: skipped, no price-table registry wired',
        );
        break;
      }
      await runComputeCostAttribution(
        db as Parameters<typeof runComputeCostAttribution>[0],
        priceTables,
        { logger },
      );
      break;
    // Skill / MCP-server score rows (P13-004) — the persisted trend behind the
    // read-time comparison panels.
    case 'compute-subject-scores':
      await runComputeSubjectScores(db as Parameters<typeof runComputeSubjectScores>[0], logger);
      break;
    // LLM-as-judge over sampled transcripts (P13-009). Gated on config
    // presence: no judge credentials (or an unregistered model) means the job
    // does nothing at all rather than falling back to some default judge.
    case 'judge-sessions':
      if (judge) {
        await runJudgeSessions(
          db as Parameters<typeof runJudgeSessions>[0],
          s3,
          bucket,
          judge.config,
          judge.client,
          logger,
        );
      } else {
        await cannotRun(
          db,
          jobName,
          logger,
          'The judge is not configured. Set JUDGE_ANTHROPIC_API_KEY and JUDGE_OPERATOR_USER_ID (and a supported JUDGE_MODEL) on the ingest service, then restart it.',
        );
      }
      break;
    // Scheduled alert evaluation (P9-001). Records firing/resolving transitions.
    case 'evaluate-alerts':
      await runEvaluateAlerts(
        db as Parameters<typeof runEvaluateAlerts>[0],
        logger,
        appBaseUrl,
        emailConfig,
      );
      break;
    // One-shot historical backfill (P7-001). Dispatchable here for operator-run
    // scripts; deliberately absent from CONFIGURABLE_JOBS (no cadence) and
    // ALL_KNOWN_JOBS (not reachable via the HTTP manual-trigger endpoint).
    case 'compute-effectiveness-backfill':
      await runComputeEffectivenessBackfill(
        db as Parameters<typeof runComputeEffectivenessBackfill>[0],
        logger,
      );
      break;
    // Operator-triggered one-shot (P13-001): re-score every session whose
    // `scores` rows are behind the current scorer version. This is the path that
    // makes a scorer change cheap — bump FRICTION_VERSION or
    // SESSION_SHAPE_VERSION, trigger once. Like the backfill above it has no
    // cadence, so it stays out of CONFIGURABLE_JOBS.
    case 'rescore-effectiveness':
      await runRescoreEffectiveness(db as Parameters<typeof runRescoreEffectiveness>[0], logger);
      break;
    // Operator-triggered one-shot (P13-003): re-score every session's trajectory
    // after bumping one of the six trajectory scorer versions. No cadence, so it
    // stays out of CONFIGURABLE_JOBS like its effectiveness counterpart.
    case 'rescore-trajectory':
      await runRescoreTrajectory(db as Parameters<typeof runRescoreTrajectory>[0], logger);
      break;
    // Operator-triggered one-shot: backfill sessions.redaction_flags for
    // transcripts archived before the column existed, by scanning stored
    // (already-redacted) transcript text for [REDACTED:<class>] markers.
    case 'backfill-redaction':
      await runBackfillRedaction(
        db as Parameters<typeof runBackfillRedaction>[0],
        s3,
        bucket,
        logger,
      );
      break;
    // Operator-triggered one-shot: move sessions.ended_at to the last Stop/SessionEnd for
    // history written while ingest froze it at the first one. Safe to repeat.
    case 'backfill-session-ends':
      await runBackfillSessionEnds(db as Parameters<typeof runBackfillSessionEnds>[0], logger);
      break;
    // Gated cost reconciliation (P8-006). Uses the wired billing source (a
    // composite over whichever vendor sources index.ts could build), else the
    // NullBillingSource no-op so the job still runs (records no drift).
    case 'reconcile-cost':
      await runReconcileCost(
        db as Parameters<typeof runReconcileCost>[0],
        billingSource ?? new NullBillingSource(),
        {
          logger,
        },
      );
      break;
    // Operator-triggered reprice of historical cost against the *current* price
    // tables (P12-011). Two names, one job: the bare name reports what would
    // change, `-apply` writes it. See reprice-events.ts for why history does not
    // self-correct when a price table is fixed.
    case 'reprice-events':
    case 'reprice-events-apply':
      if (!priceTables) {
        await cannotRun(db, jobName, logger, 'No price tables are loaded. Check the ingest logs.');
        break;
      }
      await runRepriceEvents(db as Parameters<typeof runRepriceEvents>[0], priceTables, {
        apply: jobName === 'reprice-events-apply',
        logger,
      });
      break;
    // Operator-triggered repair of Claude Code history billed once per transcript line.
    // Report and `-apply`, like the reprice pair above.
    case 'repair-claude-usage':
    case 'repair-claude-usage-apply':
      if (!priceTables) {
        await cannotRun(db, jobName, logger, 'No price tables are loaded. Check the ingest logs.');
        break;
      }
      await runRepairClaudeUsage(db, s3, bucket, priceTables, {
        apply: jobName === 'repair-claude-usage-apply',
        logger,
      });
      break;
    default:
      logger?.warn({ jobName }, 'triggerJob: unknown job name');
  }
}

/** How often the scheduler looks for due jobs. */
const TICK_MS = 60_000;

export function startScheduler(deps: SchedulerDeps): SchedulerHandle {
  const { db, logger } = deps;

  let stopping = false;
  const timers: ReturnType<typeof setInterval>[] = [];
  const inFlight = new Set<Promise<void>>();

  function every(ms: number, fn: () => void): void {
    const timer = setInterval(fn, ms);
    timer.unref?.();
    timers.push(timer);
  }

  /** Runs jobs one after the other, logging failures, and lets stop() wait for them. */
  function launch(jobNames: string[], kind: 'manual' | 'scheduled'): void {
    const run = (async () => {
      for (const jobName of jobNames) {
        if (stopping) {
          return;
        }
        await triggerJob(deps, jobName, { scheduled: kind === 'scheduled' }).catch((err) => {
          logger?.error({ err, jobName }, `Scheduler: ${kind} job error`);
        });
      }
    })();
    inFlight.add(run);
    void run.finally(() => inFlight.delete(run));
  }

  // Seed default config rows for DB-driven jobs (idempotent, single round-trip).
  void (async () => {
    await closeInterruptedRuns(db, logger).catch((err) =>
      logger?.warn({ err }, 'Scheduler: failed to close interrupted job runs'),
    );
    try {
      await db.$executeRaw`
        INSERT INTO job_config (job_name, enabled, run_hour_utc, run_minute_utc)
        VALUES
          ('sweep-retention',       true, 2, 0),
          ('index-transcripts',     true, 3, 30),
          ('compute-effectiveness', true, 5, 0),
          ('compute-trajectory-scores', true, 5, 30),
          ('compute-subject-scores',    true, 6, 0),
          -- P14-006 before P14-004: the attribution job selects on the linkage
          -- this one writes.
          ('link-turn-events',           true, 6, 10),
          ('compute-cost-attribution',   true, 6, 15),
          ('evaluate-alerts',       true, 1, 0),
          -- Early, so an overnight import is materialized before anyone reads
          -- an aggregate-backed dashboard. Nothing else scheduled here depends
          -- on it — the caggs are read by apps/web, not by the other jobs.
          ('refresh-caggs',         true, 4, 0),
          -- P13-009: off by default. Enabling it is an operator decision taken
          -- in /admin/jobs, not a consequence of deploying.
          ('judge-sessions',        false, 6, 30),
          -- Off by default: it posts to every alert channel. Weekly once enabled.
          ('send-report-digest',    false, 8, 0)
        ON CONFLICT (job_name) DO NOTHING
      `;
      logger?.info('Scheduler: seeded job_config defaults');
    } catch (err) {
      logger?.error({ err }, 'Scheduler: failed to seed job_config defaults');
    }
  })();

  // ── Fixed-cadence jobs (not configurable via UI) ─────────────────────────────

  // Guards re-entrant invocations: if the previous run is still in-flight when
  // the next interval fires, we skip rather than overlap.
  function guarded(fn: () => Promise<void>, name: string): () => void {
    let running = false;
    return () => {
      if (running) {
        logger?.warn({ jobName: name }, 'Scheduler: skipping re-entrant job invocation');
        return;
      }
      running = true;
      const start = Date.now();
      const run = fn()
        .then(() => {
          logger?.info(
            { duration_ms: Date.now() - start, jobName: name },
            'Scheduler: job completed',
          );
        })
        .catch((err) => logger?.error({ err }, `Unhandled error in ${name} job`))
        .finally(() => {
          running = false;
          inFlight.delete(run);
        });
      inFlight.add(run);
    };
  }

  // Due by the last recorded start, not by a timer: a timer starts again at every boot, so a
  // service restarted more often than the interval would never run the job at all.
  const HOUR_MS = 3_600_000;
  const fixedJobs: { everyMs: number; lastFired: number; name: string; run: () => void }[] = [];
  function fixed(name: string, everyMs: number): void {
    const run = guarded(() => triggerJob(deps, name), name);
    fixedJobs.push({ everyMs, lastFired: 0, name, run });
  }

  fixed('sync-teams', HOUR_MS);
  fixed('sweep-abandoned', HOUR_MS / 6);
  fixed('sweep-scratch', HOUR_MS);
  // Stale-host detection (diagnostic): hourly sweep for hosts that went silent.
  fixed('sweep-stale-hosts', HOUR_MS);
  // GDPR deletion (high-priority, fixed cadence).
  fixed('run-deletions', 6 * HOUR_MS);
  fixed('sweep-auth-tokens', 6 * HOUR_MS);

  // Jira issue-metadata sync — gated on Jira credentials. The job itself skips issues with
  // a fresh (<6h) snapshot, so running it again is idempotent.
  if (deps.jiraConfig) {
    fixed('sync-jira', 6 * HOUR_MS);
  }

  // Cost reconciliation (P8-006) — gated, disabled by default. Always reconciles the
  // previous calendar month, so a daily run is idempotent.
  if (deps.billingReconciliationEnabled) {
    fixed('reconcile-cost', 24 * HOUR_MS);
  }

  // The due time each configurable job was last fired for. `job_runs` is what survives a
  // restart; this covers a job whose row is not written yet, or never is (one that skips
  // itself because it is not configured).
  const firedFor = new Map<string, number>();

  // ── DB-driven configurable nightly jobs — polled every 60 s ─────────────────
  every(TICK_MS, () => {
    void (async () => {
      const now = new Date();

      let configs: Array<{
        enabled: boolean;
        jobName: string;
        runHourUtc: number;
        runMinuteUtc: number;
        runRequestedAt: Date | null;
        updatedAt: Date;
      }>;
      // Latest start per job, or null when it could not be read: then nothing is fired on
      // schedule this tick, since a missed run is caught up on the next one.
      let lastStart: Map<string, Date | null> | null = null;

      try {
        configs = await db.jobConfig.findMany();
      } catch (err) {
        logger?.error({ err }, 'Scheduler: failed to fetch job_config');
        return;
      }
      const jobNames = configs.filter((c) => c.enabled).map((c) => c.jobName);
      jobNames.push(...fixedJobs.map((j) => j.name));
      try {
        const runs = await db.jobRun.groupBy({
          _max: { startedAt: true },
          by: ['jobName'],
          where: {
            jobName: { in: jobNames },
            // No cadence is longer than a day; older rows only make this slower.
            startedAt: { gte: new Date(now.getTime() - 25 * 3_600_000) },
          },
        });
        lastStart = new Map(runs.map((r) => [r.jobName, r._max.startedAt]));
      } catch (err) {
        logger?.error({ err }, 'Scheduler: failed to read job history');
      }
      if (stopping) {
        return;
      }
      if (lastStart) {
        for (const job of fixedJobs) {
          // The later of the recorded start and ours: a job that skips itself, or that keeps
          // no history (sweep-scratch), writes no row.
          const last = Math.max(lastStart.get(job.name)?.getTime() ?? 0, job.lastFired);
          // Half a tick of slack, so a start recorded just after its tick does not cost a minute.
          if (now.getTime() - last >= job.everyMs - TICK_MS / 2) {
            job.lastFired = now.getTime();
            job.run();
          }
        }
      }

      const dueJobs: { due: Date; jobName: string }[] = [];

      // Batch-fetch the most recent run for all pending manual triggers in one query.
      const pendingTriggers = configs.filter((c) => c.runRequestedAt);
      const recentRuns =
        pendingTriggers.length > 0
          ? await db.jobRun
              .findMany({
                orderBy: { startedAt: 'desc' },
                select: { jobName: true, startedAt: true },
                where: { jobName: { in: pendingTriggers.map((c) => c.jobName) } },
              })
              .catch(() => [] as { jobName: string; startedAt: Date }[])
          : [];
      // recentRuns is ordered startedAt DESC — iterate once, keeping only the
      // first (newest) occurrence per job name so we don't overwrite it with an
      // older run when the same job has multiple history rows.
      const latestRunByJob = new Map<string, Date>();
      for (const r of recentRuns) {
        if (!latestRunByJob.has(r.jobName)) {
          latestRunByJob.set(r.jobName, r.startedAt);
        }
      }

      for (const cfg of configs) {
        // Manual-trigger path: runRequestedAt set by the web UI or by
        // POST /admin/jobs/:name/run on the ingest admin router.
        if (cfg.runRequestedAt) {
          // A configurable job the operator switched off does not run, however it
          // was asked for. `enabled` is the switch that turns judge-sessions'
          // spending — and its model reads of developer transcripts — on; a
          // manual trigger that ignores it makes the switch advisory. This is
          // enforced here, in the layer that actually dispatches, so it holds for
          // callers other than the UI.
          //
          // Scoped to CONFIGURABLE_JOBS deliberately: for every other name
          // `enabled = false` is not an operator decision but the placeholder the
          // admin router upserts (see routes/admin.ts) for a job that has no
          // cadence at all and is only ever run by hand. Refusing those would
          // break the operator-drain path rather than protect anything.
          if (!cfg.enabled && CONFIGURABLE_JOB_NAMES.has(cfg.jobName)) {
            logger?.warn(
              { jobName: cfg.jobName },
              'Scheduler: manual run refused, job is disabled',
            );
            // Clear the request, so a disabled job neither re-refuses on every
            // poll nor fires the moment someone re-enables it for another reason.
            try {
              await db.jobConfig.update({
                data: { runRequestedAt: null },
                where: { jobName: cfg.jobName },
              });
            } catch (err) {
              logger?.warn(
                { err, jobName: cfg.jobName },
                'Scheduler: failed to clear run_requested_at for a refused manual run',
              );
            }
            continue;
          }

          const latestRun = latestRunByJob.get(cfg.jobName);
          const recentRun = latestRun && latestRun > cfg.runRequestedAt;

          if (!recentRun) {
            logger?.info({ jobName: cfg.jobName }, 'Scheduler: manual run requested');
            // Clear flag before launching — if the update fails we skip this
            // poll tick rather than risk double-firing on the next one.
            try {
              await db.jobConfig.update({
                data: { runRequestedAt: null },
                where: { jobName: cfg.jobName },
              });
            } catch (err) {
              logger?.warn(
                { err, jobName: cfg.jobName },
                'Scheduler: failed to clear run_requested_at, skipping trigger',
              );
              continue;
            }
            launch([cfg.jobName], 'manual');
            continue;
          }

          // A run that started after the request has already answered it (a scheduled
          // run that was queued when the admin clicked, say). The flag was left set
          // here, and since this branch never reached the scheduled path below, the job
          // then ran neither by hand nor on its schedule again, with nothing logged.
          // Clear it and carry on to the scheduled check like any other job.
          logger?.info(
            { jobName: cfg.jobName },
            'Scheduler: manual run already satisfied by a later run',
          );
          try {
            await db.jobConfig.update({
              data: { runRequestedAt: null },
              where: { jobName: cfg.jobName },
            });
          } catch (err) {
            logger?.warn(
              { err, jobName: cfg.jobName },
              'Scheduler: failed to clear a satisfied run_requested_at',
            );
          }
        }

        // Scheduled-run path.
        if (!cfg.enabled) {
          continue;
        }
        // Due means "has not run since it was last meant to", not "it is that minute
        // now", so a restart or a stalled tick delays a run instead of losing the day.
        const due = lastDueAt(now, cfg.runHourUtc, cfg.runMinuteUtc);
        // A row written after the due time is a new install, or a schedule the operator has
        // just changed: neither owes a run for a time that had already passed.
        if (!lastStart || cfg.updatedAt > due || firedFor.get(cfg.jobName) === due.getTime()) {
          continue;
        }
        const lastRun = lastStart.get(cfg.jobName);
        if (lastRun && lastRun >= due) {
          continue;
        }
        firedFor.set(cfg.jobName, due.getTime());
        dueJobs.push({ due, jobName: cfg.jobName });
      }

      if (dueJobs.length > 0) {
        // Several at once means catching up. Keep the scheduled order and do not overlap:
        // compute-cost-attribution reads what link-turn-events writes.
        dueJobs.sort((a, b) => a.due.getTime() - b.due.getTime());
        const jobNames = dueJobs.map((j) => j.jobName);
        logger?.info({ jobNames }, 'Scheduler: firing scheduled jobs');
        launch(jobNames, 'scheduled');
      }
    })();
  });

  logger?.info(
    {
      judge: deps.judge !== undefined,
      reconcileCost: deps.billingReconciliationEnabled === true,
      reconcileCostSource: deps.billingSource ? 'vendor' : 'null',
      syncJira: deps.jiraConfig !== undefined,
    },
    'Job scheduler started (DB-poll every 60s for the job_config cadences: sweep-retention, index-transcripts, compute-effectiveness, compute-trajectory-scores, compute-subject-scores, link-turn-events, compute-cost-attribution, evaluate-alerts, judge-sessions; fixed: sync-teams 1h, sweep-abandoned 10m, sweep-scratch 1h, sweep-stale-hosts 1h, run-deletions 6h, sweep-auth-tokens 6h; sync-jira 6h when configured; reconcile-cost daily when enabled)',
  );

  return {
    async stop(graceMs) {
      stopping = true;
      for (const timer of timers) {
        clearInterval(timer);
      }
      if (inFlight.size > 0) {
        await Promise.race([
          Promise.allSettled([...inFlight]),
          new Promise((resolve) => setTimeout(resolve, graceMs)),
        ]);
      }
      return inFlight.size === 0;
    },
  };
}
