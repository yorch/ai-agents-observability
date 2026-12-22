-- Hand-hardened (see packages/db/AGENTS.md, "After the first release").
-- auth_tokens.machine_label and last_used_at: let a user tell their CLI tokens apart
-- before revoking one. Both are nullable, so existing rows are not rewritten and the
-- previous release keeps working while it still runs. Session-level lock_timeout: every
-- ingest request may read this table, so fail fast rather than queue behind a long lock.
-- Never edit this file after it has been applied anywhere; add a new directory.

SET lock_timeout = '10s';

-- AlterTable
ALTER TABLE "auth_tokens" ADD COLUMN IF NOT EXISTS "machine_label" TEXT,
ADD COLUMN IF NOT EXISTS "last_used_at" TIMESTAMPTZ(6);

RESET lock_timeout;
