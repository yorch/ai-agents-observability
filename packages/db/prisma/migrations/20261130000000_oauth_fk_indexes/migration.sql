-- Hand-hardened (see packages/db/AGENTS.md, "After the first release").
-- Indexes for the foreign-key columns of the OAuth tables that had none
-- (docs/mcp/REVIEW-db.md B1). Every one of these tables is ON DELETE CASCADE from
-- oauth_clients (and codes also from users): without the index each deleted client
-- sequentially scans the child tables, and the GC anti-joins scan them too, so OAuth
-- GC on a table of a few hundred thousand token rows ran for over a minute.
--
--   * CREATE INDEX IF NOT EXISTS: safe on a database that already has the index.
--   * lock_timeout / statement_timeout as SESSION-level SET, reset at the end.
--     Prisma does not run a directory as one transaction, so `SET LOCAL` would be a
--     no-op here (verified against the real `prisma migrate deploy`). CREATE INDEX
--     takes a SHARE lock that blocks writers of the table. If a long writer holds
--     the table, this migration FAILS FAST instead of queueing behind it (and, in
--     turn, queueing every later writer behind itself). Every statement is
--     idempotent, so a failed attempt is a retryable no-op: see "Upgrade locking"
--     in packages/db/AGENTS.md for the recovery (`prisma migrate resolve
--     --rolled-back 20261130000000_oauth_fk_indexes`, then re-run the runner).
-- Never edit this file after it has been applied anywhere; add a new directory.

SET lock_timeout = '10s';
SET statement_timeout = '15min';

-- CreateIndex
CREATE INDEX IF NOT EXISTS "oauth_authorization_requests_client_id_idx" ON "oauth_authorization_requests"("client_id");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "oauth_authorization_codes_client_id_idx" ON "oauth_authorization_codes"("client_id");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "oauth_authorization_codes_user_id_idx" ON "oauth_authorization_codes"("user_id");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "oauth_tokens_client_id_idx" ON "oauth_tokens"("client_id");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "oauth_consents_client_id_idx" ON "oauth_consents"("client_id");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "oauth_confirmations_client_id_idx" ON "oauth_confirmations"("client_id");

RESET lock_timeout;
RESET statement_timeout;
