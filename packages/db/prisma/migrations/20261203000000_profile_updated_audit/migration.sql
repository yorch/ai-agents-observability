-- Hand-hardened (see packages/db/AGENTS.md, "After the first release").
-- Adds the AuditAction for an own-profile change (display name and/or email), written
-- in the same transaction as the change. It records WHICH fields changed, never their
-- values (the email is PII), and it is the durable count behind the MCP tool's
-- 5-display-name-changes-per-day limit (the old in-process ledger reset on restart).
--   * ALTER TYPE ... ADD VALUE IF NOT EXISTS (safe on a database that already
--     carries the value: hand-applied, earlier branch, or a retried attempt)
-- Nothing here USES the new enum value, which is what makes ADD VALUE legal
-- inside the transaction Prisma may wrap this file in (PG12+). A directory is NOT
-- one transaction under Prisma 7, so the single statement is idempotent on retry.
-- No table is touched, so no lock_timeout is needed (an enum ADD VALUE takes no
-- table lock); the lock_timeout/RESET pattern of 20261130000000 is for index builds.
-- The limit's scan is covered by the existing audit_log_actor_user_id_ts_idx.
-- Layer 1 (prisma migrate deploy): applied exactly once per database by name.
-- Never edit this file after it has been applied anywhere; add a new directory.

-- AlterEnum
ALTER TYPE "AuditAction" ADD VALUE IF NOT EXISTS 'PROFILE_UPDATED';
