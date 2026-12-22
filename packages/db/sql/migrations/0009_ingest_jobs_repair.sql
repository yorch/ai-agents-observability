-- 0009_ingest_jobs_repair.sql
--
-- `transcript_index` was filled by a parser that read a line shape almost no agent writes, so
-- nearly every session got one `__empty__` placeholder row and was never looked at again.
--
-- Deletes those placeholders (and nothing else), and adds `indexed_at`, the upload time of the
-- transcript the rows were made from. Rows that already exist keep NULL, which the
-- index-transcripts job reads as "index once more"; it replaces a session's rows only after it
-- has read the transcript, so what is searchable today stays searchable until then. The first
-- run after the upgrade reads every stored transcript once.
--
-- The default is set in a second statement on purpose: with it in ADD COLUMN, every existing
-- row would be marked as up to date. It covers writers that do not name the column (the seed).
DELETE FROM transcript_index WHERE role = '__empty__';

ALTER TABLE transcript_index ADD COLUMN IF NOT EXISTS indexed_at TIMESTAMPTZ;

ALTER TABLE transcript_index ALTER COLUMN indexed_at SET DEFAULT now();

-- The report digest is opt-in, but older releases seeded it enabled, so it went to every alert
-- channel without anyone asking. Turn it off where it still has the seeded time. An admin who
-- wants it enables it on /admin/jobs, and it is then sent weekly.
UPDATE job_config SET enabled = false, updated_at = now()
WHERE job_name = 'send-report-digest' AND enabled AND run_hour_utc = 8 AND run_minute_utc = 0;
