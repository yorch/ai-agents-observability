import {
  CONFIGURABLE_JOBS as CONFIGURABLE_JOB_LIST,
  MAINTENANCE_JOBS as MAINTENANCE_JOB_LIST,
} from '@ai-agents-observability/schemas';

import type { ActionCtx } from './ctx';
import { ActionFailure, type ActionOutcome, actionFail } from './errors';
import { adminWrite, auditAdmin } from './live-admin';

/**
 * Configurable-job writes (M10b, E8). Same shape as `alerts.ts`: live admin
 * re-check and audit row both inside the write transaction.
 */

/**
 * The jobs `/admin/jobs` may enable or reschedule. The list itself lives in
 * `@ai-agents-observability/schemas` (`CONFIGURABLE_JOBS`), the one definition the
 * ingest scheduler and the web page also read. A `job_config` row is NOT proof a
 * job belongs here: ingest upserts placeholder rows for fixed-timer and operator
 * jobs (`reprice-events-apply`, `run-deletions`, ...) that must never acquire a
 * schedule from this form.
 */
export const CONFIGURABLE_JOBS: ReadonlySet<string> = new Set<string>(CONFIGURABLE_JOB_LIST);

/** Jobs with no schedule that an admin may start by hand (see `packages/schemas/src/jobs.ts`). */
export const MAINTENANCE_JOBS: ReadonlySet<string> = new Set<string>(MAINTENANCE_JOB_LIST);

/** Manual runs that delete or rewrite stored data. */
const DESTRUCTIVE_RUNS: ReadonlySet<string> = new Set([
  'repair-claude-usage-apply',
  'reprice-events-apply',
  'sweep-retention',
]);

/**
 * The only evaluator of alert rules (including `secret_exposure`); the scheduler skips it
 * when disabled, so turning it off or moving its schedule switches security alerting off.
 */
export const ALERT_EVALUATION_JOB = 'evaluate-alerts';

/**
 * Jobs whose schedule is a privilege decision: enabling `judge-sessions` starts
 * paid model reads of developer transcripts; touching `sweep-retention` can stop
 * transcripts ageing out; `send-report-digest` posts to every alert channel.
 */
export const SENSITIVE_JOBS: ReadonlySet<string> = new Set([
  'judge-sessions',
  'sweep-retention',
  'send-report-digest',
  ALERT_EVALUATION_JOB,
]);

/** Posts the weekly totals to every enabled alert channel. */
export const REPORT_DIGEST_JOB = 'send-report-digest';

export type JobMutation =
  | { kind: 'config'; jobName: string; enabled: boolean; wasEnabled?: boolean | undefined }
  | { kind: 'trigger'; jobName: string };

/**
 * Approval tier on mcp. Tier 2: newly enabling `judge-sessions` (paid model
 * reads of transcripts), disabling `sweep-retention`, or a run in `DESTRUCTIVE_RUNS`. Rescheduling an already-enabled
 * `judge-sessions` and every other job is tier 1. `evaluate-alerts`: every change and
 * every run is tier 2 (it is what delivers security alerts).
 */
export function classifyJobMutation(m: JobMutation): 1 | 2 {
  // Any change to, or manual run of, the alert evaluator is tier 2 (review F2).
  if (m.jobName === ALERT_EVALUATION_JOB) {
    return 2;
  }
  // The digest posts to every enabled channel: a run does it now, enabling it every week.
  if (m.jobName === REPORT_DIGEST_JOB) {
    return m.kind === 'trigger' || (m.enabled && m.wasEnabled !== true) ? 2 : 1;
  }

  if (m.kind === 'trigger') {
    return DESTRUCTIVE_RUNS.has(m.jobName) ? 2 : 1;
  }
  if (m.jobName === 'judge-sessions') {
    return m.enabled && m.wasEnabled !== true ? 2 : 1;
  }
  if (m.jobName === 'sweep-retention') {
    return m.enabled ? 1 : 2;
  }
  return 1;
}

const pad2 = (n: number) => String(n).padStart(2, '0');

function notConfigurable(jobName: string) {
  return actionFail(
    'invalid_input',
    `"${jobName}" has no editable schedule — it runs on a fixed timer or by operator trigger only.`,
  );
}

export type JobWriteValue = { message: string; tier: 1 | 2 };

export async function updateJobConfig(
  ctx: ActionCtx,
  input: {
    jobName: string;
    enabled: boolean;
    runHourUtc: number;
    runMinuteUtc: number;
    /** What the editor was showing. A row that no longer matches is not overwritten. */
    expected?: { enabled: boolean; runHourUtc: number; runMinuteUtc: number } | undefined;
  },
): Promise<ActionOutcome<JobWriteValue>> {
  const jobName = input.jobName.trim();
  const { enabled, runHourUtc, runMinuteUtc } = input;
  // Reported separately: folding a missing job name into the hour/minute branch
  // answers "which job?" with "Hour must be 0-23".
  if (!jobName) {
    return actionFail('invalid_input', 'Missing job name.');
  }
  if (
    !Number.isInteger(runHourUtc) ||
    !Number.isInteger(runMinuteUtc) ||
    runHourUtc < 0 ||
    runHourUtc > 23 ||
    runMinuteUtc < 0 ||
    runMinuteUtc > 59
  ) {
    return actionFail('invalid_input', 'Hour must be 0-23 and minute 0-59.');
  }
  if (!CONFIGURABLE_JOBS.has(jobName)) {
    return notConfigurable(jobName);
  }
  return adminWrite(ctx, async (tx) => {
    const before = await tx.jobConfig.findUnique({ where: { jobName } });
    if (!before) {
      return failNotFound('Job not found — refresh and try again.');
    }
    // Compared by value, not `updatedAt`: the scheduler and "Run now" touch the row too.
    // The predicate makes check and write one statement, so two saves cannot both pass.
    const { count } = await tx.jobConfig.updateMany({
      data: { enabled, runHourUtc, runMinuteUtc },
      where: { jobName, ...input.expected },
    });
    if (count === 0) {
      throw new ActionFailure(
        'conflict',
        'Someone else changed this job since you opened the page. It now shows their schedule; check it and save again.',
      );
    }
    // ADMIN_JOB_CONFIG_CHANGED, not ADMIN_JOB_TRIGGERED: a schedule change is a
    // standing decision, a manual run is a single act.
    await auditAdmin(
      tx,
      ctx,
      'ADMIN_JOB_CONFIG_CHANGED',
      `Job "${jobName}" ${enabled ? 'enabled' : 'disabled'}, scheduled ${pad2(runHourUtc)}:${pad2(runMinuteUtc)} UTC (was ${before.enabled ? 'enabled' : 'disabled'}, ${pad2(before.runHourUtc)}:${pad2(before.runMinuteUtc)} UTC)`,
    );
    return {
      message: 'Schedule saved.',
      tier: classifyJobMutation({ enabled, jobName, kind: 'config', wasEnabled: before.enabled }),
    };
  });
}

export async function triggerJob(
  ctx: ActionCtx,
  input: { jobName: string },
): Promise<ActionOutcome<JobWriteValue>> {
  const jobName = input.jobName.trim();
  if (!jobName) {
    return actionFail('invalid_input', 'Missing job name.');
  }
  const maintenance = MAINTENANCE_JOBS.has(jobName);
  if (!maintenance && !CONFIGURABLE_JOBS.has(jobName)) {
    return notConfigurable(jobName);
  }
  return adminWrite(ctx, async (tx) => {
    if (maintenance) {
      // The row only carries the request: `enabled: false` keeps it off any schedule, and the
      // scheduler ignores it for these names (the ingest admin route writes the same row).
      await tx.jobConfig.upsert({
        create: {
          enabled: false,
          jobName,
          runHourUtc: 0,
          runMinuteUtc: 0,
          runRequestedAt: ctx.now(),
        },
        update: { runRequestedAt: ctx.now() },
        where: { jobName },
      });
      return requested(tx);
    }
    // `enabled` is in the predicate, not merely in the UI: a job an admin
    // switched off must not be runnable from here either.
    const { count } = await tx.jobConfig.updateMany({
      data: { runRequestedAt: ctx.now() },
      where: { enabled: true, jobName },
    });
    if (count === 0) {
      return failNotFound(
        'Job not found or disabled — enable it first, then refresh and try again.',
      );
    }
    return requested(tx);
  });

  async function requested(tx: Parameters<typeof auditAdmin>[0]): Promise<JobWriteValue> {
    await auditAdmin(tx, ctx, 'ADMIN_JOB_TRIGGERED', `Manual run requested for job "${jobName}"`);
    return {
      message: 'Run requested — the scheduler picks it up within a minute.',
      tier: classifyJobMutation({ jobName, kind: 'trigger' }),
    };
  }
}

function failNotFound(message: string): never {
  throw new ActionFailure('not_found', message);
}
