import {
  CONFIGURABLE_JOBS,
  classifyJobMutation,
  triggerJob,
  updateJobConfig,
} from '@ai-agents-observability/actions';
import { adminTriggerJob, adminUpdateJobConfig } from '@ai-agents-observability/schemas';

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
    throw new McpToolError('invalid_input', 'This job has no editable schedule or manual run.');
  }
  await lockRows(ctx, 'job_config', [job]);
  const row = await ctx.db.jobConfig.findUnique({ where: { jobName: job } });
  if (!row) {
    throw notFound();
  }
  return row;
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
        throw new McpToolError('invalid_input', 'Nothing to change.');
      }
      const row = await loadJob(ctx, input.job);
      const enabled = input.enabled ?? row.enabled;
      const hour = input.run_hour_utc ?? row.runHourUtc;
      const minute = input.run_minute_utc ?? row.runMinuteUtc;
      // The domain's own classification, shown so the approval reads the same as the guard.
      const tier = classifyJobMutation({
        enabled,
        jobName: input.job,
        kind: 'config',
        wasEnabled: row.enabled,
      });
      return {
        beforeHash: await hashBeforeImage(jobState(row)),
        diff: [
          entry('enabled', row.enabled, enabled),
          entry('hour_utc', row.runHourUtc, hour),
          entry('minute_utc', row.runMinuteUtc, minute),
        ],
        targets: [row.jobName],
        will_change:
          tier === 2 ? 'Change the schedule of a sensitive job' : 'Change the schedule of this job',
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
        throw new McpToolError('conflict', 'The job is disabled; enable it first.');
      }
      return {
        beforeHash: await hashBeforeImage(jobState(row)),
        diff: [entry('run_requested', row.runRequestedAt !== null, true)],
        targets: [row.jobName],
        will_change: 'Request a one-off run of this job',
      };
    },
  },
);

export const jobTools: readonly RegisteredTool[] = [updateConfig, trigger];
