/**
 * The jobs whose hour+minute cadence is stored in `job_config` and editable from
 * `/admin/jobs` (and the MCP admin tools). The ingest scheduler is the only reader
 * of that cadence; `apps/web` and `packages/actions` gate writes against this list.
 *
 * This is the ONE definition. Do not redeclare it in a workspace: a second copy
 * drifts silently, and nothing in the type system notices.
 *
 * A row in `job_config` is NOT proof a job belongs here. Ingest upserts placeholder
 * rows for fixed-timer and operator-only jobs (`reprice-events-apply`,
 * `run-deletions`, ...) the first time they are triggered, and those must never
 * acquire a schedule from the admin form.
 *
 * Per-entry notes (why a job is configurable rather than fixed-timer):
 *
 *   - `compute-trajectory-scores` / `compute-subject-scores` run after
 *     `compute-effectiveness`, so the shape labels they read are already written.
 *   - `link-turn-events` MUST run before `compute-cost-attribution`: it writes the
 *     `turn_number` / `parent_event_id` columns that job selects on.
 *   - `refresh-caggs` is configurable so an operator can re-time it right after a
 *     bulk import (see refresh-caggs.ts).
 *   - `judge-sessions` is seeded disabled: a fresh deployment never sends a
 *     transcript to a model because a container booted.
 */
export const CONFIGURABLE_JOBS = [
  'sweep-retention',
  'index-transcripts',
  'compute-effectiveness',
  'compute-trajectory-scores',
  'compute-subject-scores',
  'link-turn-events',
  'compute-cost-attribution',
  'evaluate-alerts',
  'refresh-caggs',
  'judge-sessions',
  'send-report-digest',
] as const;

export type ConfigurableJobName = (typeof CONFIGURABLE_JOBS)[number];

/**
 * One-off maintenance jobs: no schedule, started by hand from `/admin/jobs` or through
 * `POST /admin/jobs/:name/run` on ingest. In the order an upgrade runs them. The `-apply` half of
 * a pair writes what the bare name only reports.
 */
export const MAINTENANCE_JOBS = [
  'backfill-redaction',
  'backfill-session-ends',
  'repair-claude-usage',
  'repair-claude-usage-apply',
  'reprice-events',
  'reprice-events-apply',
] as const;

export type MaintenanceJobName = (typeof MAINTENANCE_JOBS)[number];
