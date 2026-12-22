import { CONFIGURABLE_JOBS, triggerJob, updateJobConfig } from '@ai-agents-observability/actions';
import {
  adminTriggerJob,
  adminUpdateJobConfig,
  describeJobRun,
  jobScheduleWarning,
} from '@ai-agents-observability/schemas';

import {
  defineTool,
  hashBeforeImage,
  McpToolError,
  type RegisteredTool,
  type ToolCtx,
  unwrapAction,
} from '../registry';
import { applied, assertTierHeld, entry, iso, lockRows, notFound } from './shared';

/** A configurable job's stored row, or the error a caller should see. */
async function loadJob(ctx: ToolCtx, job: string) {
  if (!CONFIGURABLE_JOBS.has(job)) {
    throw new McpToolError(
      'invalid_input',
      'This job cannot be changed or run here. See the jobs section of admin_get_settings.',
    );
  }
  await lockRows(ctx, 'job_config', [job]);
  const row = await ctx.db.jobConfig.findUnique({ where: { jobName: job } });
  if (!row) {
    throw notFound();
  }
  return row;
}

/** What the change does, in the words an approver needs: switching off is not a schedule change. */
function jobChangeText(job: string, was: boolean, now: boolean): string {
  const what =
    was && !now
      ? `Switch ${job} off. It stops running until it is switched on again.`
      : !was && now
        ? `Switch ${job} on.`
        : `Change the run time of ${job}.`;
  const warning = jobScheduleWarning(job, now);
  return warning ? `${what} ${warning}` : what;
}

function jobState(row: {
  jobName: string;
  enabled: boolean;
  runHourUtc: number;
  runMinuteUtc: number;
  runRequestedAt: Date | null;
}) {
  return {
    enabled: row.enabled,
    job: row.jobName,
    runHourUtc: row.runHourUtc,
    runMinuteUtc: row.runMinuteUtc,
    runRequestedAt: iso(row.runRequestedAt),
  };
}

const updateConfig = defineTool(
  adminUpdateJobConfig,
  async (ctx, input) => {
    const row = await loadJob(ctx, input.job);
    const enabled = input.enabled ?? row.enabled;
    const out = unwrapAction(
      await updateJobConfig(ctx.actionCtx(), {
        enabled,
        jobName: input.job,
        runHourUtc: input.run_hour_utc ?? row.runHourUtc,
        runMinuteUtc: input.run_minute_utc ?? row.runMinuteUtc,
      }),
    );
    assertTierHeld(ctx, out.tier);
    return applied(ctx, { job: input.job });
  },
  {
    async beforeImage(ctx, input) {
      return hashBeforeImage(jobState(await loadJob(ctx, input.job)));
    },
    async preview(ctx, input) {
      if (
        input.enabled === undefined &&
        input.run_hour_utc === undefined &&
        input.run_minute_utc === undefined
      ) {
        throw new McpToolError(
          'invalid_input',
          'Nothing to change. Send enabled, run_hour_utc or run_minute_utc.',
        );
      }
      const row = await loadJob(ctx, input.job);
      const enabled = input.enabled ?? row.enabled;
      const hour = input.run_hour_utc ?? row.runHourUtc;
      const minute = input.run_minute_utc ?? row.runMinuteUtc;
      return {
        beforeHash: await hashBeforeImage(jobState(row)),
        diff: [
          entry('enabled', row.enabled, enabled),
          entry('hour_utc', row.runHourUtc, hour),
          entry('minute_utc', row.runMinuteUtc, minute),
        ],
        targets: [row.jobName],
        will_change: jobChangeText(input.job, row.enabled, enabled),
      };
    },
  },
);

const trigger = defineTool(
  adminTriggerJob,
  async (ctx, input) => {
    const out = unwrapAction(await triggerJob(ctx.actionCtx(), { jobName: input.job }));
    assertTierHeld(ctx, out.tier);
    return applied(ctx, { job: input.job, run_requested_at: ctx.now().toISOString() });
  },
  {
    async beforeImage(ctx, input) {
      return hashBeforeImage(jobState(await loadJob(ctx, input.job)));
    },
    async preview(ctx, input) {
      const row = await loadJob(ctx, input.job);
      if (!row.enabled) {
        throw new McpToolError(
          'conflict',
          'The job is switched off. Switch it on with admin_update_job_config first.',
        );
      }
      return {
        beforeHash: await hashBeforeImage(jobState(row)),
        diff: [entry('run_requested', row.runRequestedAt !== null, true)],
        targets: [row.jobName],
        will_change: `Run ${input.job} once, within a minute. ${describeJobRun(input.job)}`,
      };
    },
  },
);

export const jobTools: readonly RegisteredTool[] = [updateConfig, trigger];
