import { CONFIGURABLE_JOBS as CONFIGURABLE_JOB_LIST } from '@ai-agents-observability/schemas';

/**
 * The jobs `/admin/jobs` may enable, reschedule, or run. The list is defined once,
 * in `@ai-agents-observability/schemas` (`CONFIGURABLE_JOBS`), which the ingest
 * scheduler and `packages/actions` also read. This module keeps the web import
 * path and the `ReadonlySet` shape it always exposed.
 *
 * This lives outside `admin/jobs/actions.ts` because that file is `'use server'`,
 * which may export only async functions — and the page needs the same list to
 * tell "you can enable this" apart from "this is not yours to enable".
 *
 * **A row in `job_config` is not proof a job belongs here.** `POST
 * /admin/jobs/:name/run` on the ingest service upserts a placeholder row
 * (`enabled = false`, 00:00) for every name it accepts, so a fixed-timer or
 * operator-only job acquires a row — and therefore a row on this page — the
 * first time anyone triggers it. Without this list, ticking Enabled on one of
 * those would put it on a nightly schedule it was deliberately never given
 * (`reprice-events-apply`, `run-deletions`, `sync-teams`, `sync-jira`,
 * `sweep-abandoned`, `sweep-scratch`, `backfill-redaction`).
 */
export const CONFIGURABLE_JOBS: ReadonlySet<string> = new Set<string>(CONFIGURABLE_JOB_LIST);
