import { getJobConfigsAndRecentRuns } from '@ai-agents-observability/queries/page-queries/admin';
import {
  getJobRunHistory,
  type JobRunEntry,
} from '@ai-agents-observability/queries/page-queries/admin-ops';
import { MAINTENANCE_JOBS } from '@ai-agents-observability/schemas';
import {
  ActionForm,
  Badge,
  type BadgeTone,
  Button,
  Card,
  Cell,
  EmptyState,
  PageHeader,
  Row,
  Select,
  Table,
} from '@/components/ui';
import { JOB_DESCRIPTIONS, plainJobError } from '@/lib/admin-descriptions';
import { CONFIGURABLE_JOBS } from '@/lib/configurable-jobs';
import { fmtDateTime, fmtUsd } from '@/lib/fmt';
import { getJudgeSpend } from '@/lib/judge-queries';
import '@/lib/queries-config';
import { requireOrgAdmin } from '@/lib/roles';

import { triggerJob, updateJobConfig } from './actions';

export const metadata = { title: 'Jobs · Admin' };

const pad = (n: number) => String(n).padStart(2, '0');
// The same on every row — only each `Select`'s `defaultValue` differs.
const HOUR_OPTIONS = Array.from({ length: 24 }, (_, i) => (
  <option key={i} value={i}>
    {pad(i)}
  </option>
));
const QUARTERS = [0, 15, 30, 45];

/** The quarter hours plus the stored minute, so saving a row never moves a job by itself. */
function minuteOptions(current: number) {
  return [...new Set([...QUARTERS, current])]
    .sort((a, b) => a - b)
    .map((m) => (
      <option key={m} value={m}>
        {pad(m)}
      </option>
    ));
}

export const dynamic = 'force-dynamic';

export default async function AdminJobsPage() {
  await requireOrgAdmin();

  const [{ configs }, history, judgeSpend] = await Promise.all([
    getJobConfigsAndRecentRuns(),
    getJobRunHistory(),
    // P13-009: the platform's own eval bill, beside the switch that turns the
    // spending on. Aggregate money only — no session, no developer, no label.
    getJudgeSpend(),
  ]);

  const runsByJob = Map.groupBy(history, (r) => r.jobName);
  const maintenance = new Set<string>(MAINTENANCE_JOBS);
  const requestedAt = new Map(configs.map((c) => [c.jobName, c.runRequestedAt]));

  return (
    <div className="space-y-6">
      <PageHeader
        breadcrumb="Admin"
        title="Jobs"
        description="Turn scheduled jobs on or off, change when they run, or run one now. Changes take effect within a minute."
      />

      {judgeSpend.scoredSessions > 0 && (
        <Card
          title="Automated evaluation spend"
          caption="Trailing 30 days — what the judge-sessions job cost to run"
        >
          <p className="text-sm text-text-2">
            <span className="font-mono text-text">{fmtUsd(judgeSpend.costUsd)}</span> across{' '}
            {judgeSpend.scoredSessions} scored session
            {judgeSpend.scoredSessions === 1 ? '' : 's'}. Per-session evaluation output is visible
            only to the developer whose session it is.
          </p>
        </Card>
      )}

      {configs.length === 0 ? (
        <EmptyState>
          No job configs yet — they appear once the ingest service starts and seeds the defaults.
        </EmptyState>
      ) : (
        <Card>
          <Table
            columns={[
              { label: 'Job' },
              { label: 'Enabled and schedule (UTC)' },
              { label: 'Last runs' },
            ]}
          >
            {configs.map((cfg) => {
              // A row exists for one of these once it has been run; they have their own table.
              if (maintenance.has(cfg.jobName)) {
                return null;
              }
              const runs = runsByJob.get(cfg.jobName) ?? [];
              const configurable = CONFIGURABLE_JOBS.has(cfg.jobName);
              const schedule = `${cfg.enabled}:${cfg.runHourUtc}:${cfg.runMinuteUtc}`;
              return (
                <Row key={cfg.jobName}>
                  <Cell className="w-72 py-3 align-top text-xs text-text">
                    <p className="font-medium">{cfg.jobName}</p>
                    <p className="mt-0.5 text-text-3">{JOB_DESCRIPTIONS[cfg.jobName]}</p>
                    <div className="mt-2">
                      {/* No "Run now" for a disabled job: the scheduler refuses a
                          manual trigger for one. */}
                      {!configurable ? null : cfg.enabled ? (
                        <RunNow jobName={cfg.jobName} />
                      ) : (
                        <span className="text-text-3">Disabled — enable to run</span>
                      )}
                    </div>
                  </Cell>

                  <Cell className="py-3 align-top">
                    {!configurable ? (
                      <span className="text-xs text-text-3">
                        No schedule to edit. It runs on a fixed timer.
                      </span>
                    ) : (
                      // Enabled + schedule form — submitted together
                      <ActionForm
                        action={updateJobConfig}
                        className="flex max-w-md flex-wrap items-center gap-4"
                      >
                        <input type="hidden" name="jobName" value={cfg.jobName} />
                        <input type="hidden" name="expected" value={schedule} />
                        <label
                          htmlFor={`enabled-${cfg.jobName}`}
                          className="flex cursor-pointer items-center gap-2 text-xs text-text-2"
                        >
                          {/* Keyed on the stored schedule: a change made elsewhere
                              replaces what an open page shows. */}
                          <input
                            key={schedule}
                            id={`enabled-${cfg.jobName}`}
                            type="checkbox"
                            name="enabled"
                            defaultChecked={cfg.enabled}
                            className="rounded"
                          />
                          Enabled
                        </label>

                        <label
                          htmlFor={`hour-${cfg.jobName}`}
                          className="flex items-center gap-1 text-xs text-text-2"
                        >
                          Hour
                          <Select
                            key={schedule}
                            size="sm"
                            id={`hour-${cfg.jobName}`}
                            name="runHourUtc"
                            defaultValue={cfg.runHourUtc}
                          >
                            {HOUR_OPTIONS}
                          </Select>
                        </label>

                        <label
                          htmlFor={`min-${cfg.jobName}`}
                          className="flex items-center gap-1 text-xs text-text-2"
                        >
                          Min
                          <Select
                            key={schedule}
                            size="sm"
                            id={`min-${cfg.jobName}`}
                            name="runMinuteUtc"
                            defaultValue={cfg.runMinuteUtc}
                          >
                            {minuteOptions(cfg.runMinuteUtc)}
                          </Select>
                        </label>

                        <Button size="sm" variant="secondary" type="submit">
                          Save
                        </Button>
                      </ActionForm>
                    )}
                  </Cell>

                  <Cell className="py-3 align-top text-xs text-text-2">
                    <Runs requestedAt={cfg.runRequestedAt} runs={runs} />
                  </Cell>
                </Row>
              );
            })}
          </Table>
        </Card>
      )}

      <Card
        title="One-off maintenance"
        caption="These have no schedule. Run them by hand, for example after an upgrade."
      >
        <Table columns={[{ label: 'Job' }, { label: 'Last runs' }]}>
          {MAINTENANCE_JOBS.map((jobName) => (
            <Row key={jobName}>
              <Cell className="py-3 align-top text-xs text-text">
                <p className="font-medium">{jobName}</p>
                <p className="mt-0.5 max-w-prose text-text-3">{JOB_DESCRIPTIONS[jobName]}</p>
                <div className="mt-2">
                  <RunNow jobName={jobName} />
                </div>
              </Cell>
              <Cell className="py-3 align-top text-xs text-text-2">
                <Runs
                  requestedAt={requestedAt.get(jobName) ?? null}
                  runs={runsByJob.get(jobName) ?? []}
                />
              </Cell>
            </Row>
          ))}
        </Table>
      </Card>
    </div>
  );
}

function RunNow({ jobName }: { jobName: string }) {
  return (
    <ActionForm action={triggerJob}>
      <input type="hidden" name="jobName" value={jobName} />
      <Button size="sm" type="submit" aria-label={`Run now: ${jobName}`}>
        Run now
      </Button>
    </ActionForm>
  );
}

/** What a run left behind: its result when it succeeded, otherwise why it did not. */
function runText(run: JobRunEntry): string | null {
  if (!run.errorText) {
    return null;
  }
  return run.status === 'success' ? run.errorText : plainJobError(run.errorText);
}

function Runs({ requestedAt, runs }: { requestedAt: Date | null; runs: JobRunEntry[] }) {
  const run = runs[0];
  // A manual "Run now" that the scheduler hasn't picked up yet: the request is newer than the
  // latest run (or there is no run at all).
  const queued = requestedAt != null && (!run || requestedAt > run.startedAt);
  return (
    <>
      {/* A queued manual run renders BESIDE the last outcome, never in place of it, so a failed
          run stays visible. */}
      <div className="flex flex-wrap items-center gap-1.5">
        {run ? <RunLine run={run} /> : null}
        {queued ? <Badge tone="neutral">queued</Badge> : null}
        {!run && !queued ? <span className="text-text-3">Never run</span> : null}
      </div>
      {run && runText(run) ? <p className="mt-1 max-w-sm break-words">{runText(run)}</p> : null}
      {runs.length > 1 ? (
        <details className="mt-1">
          <summary className="cursor-pointer text-text-3">Earlier runs</summary>
          <ul className="mt-1 space-y-1">
            {runs.slice(1).map((r) => (
              <li key={r.startedAt.toISOString()}>
                <div className="flex flex-wrap items-center gap-1.5">
                  <RunLine run={r} />
                </div>
                {runText(r) ? (
                  <p className="max-w-sm break-words text-text-3">{runText(r)}</p>
                ) : null}
              </li>
            ))}
          </ul>
        </details>
      ) : null}
    </>
  );
}

const JOB_STATUS: Record<string, { label: string; tone: BadgeTone }> = {
  error: { label: 'failed', tone: 'crit' },
  partial: { label: 'partly failed', tone: 'warn' },
  running: { label: 'running', tone: 'accent' },
  success: { label: 'success', tone: 'good' },
};

function RunLine({ run }: { run: JobRunEntry }) {
  const status = JOB_STATUS[run.status] ?? { label: run.status, tone: 'neutral' as const };
  return (
    <>
      <Badge tone={status.tone}>{status.label}</Badge>
      <span className="whitespace-nowrap">{fmtDateTime(run.startedAt)} UTC</span>
    </>
  );
}
