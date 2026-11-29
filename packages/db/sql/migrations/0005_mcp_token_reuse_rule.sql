-- 0005_mcp_token_reuse_rule.sql
--
-- Seeds the `mcp_token_reuse` alert rule (M37). A SECURITY rule: it fires when
-- audit_log holds MCP_TOKEN_REUSE_DETECTED rows inside the window, i.e. a rotated
-- OAuth refresh token or a used authorization code was replayed and its token
-- family was revoked.
--
-- Unlike the optional 0002/0003 rules this one is ENABLED by default: it has no
-- baseline to tune and a single event is already the signal (threshold 1), so it
-- is silent on a healthy install and an upgrade that never sees a replayed token
-- adds no noise. The defaults live in params (threshold, windowHours) and in
-- packages/schemas/src/alerts.ts (MCP_TOKEN_REUSE_*). Disabling, silencing or
-- raising the threshold is a tier-2 action over MCP (packages/actions
-- SECURITY_RULE_TYPES).
--
-- Idempotent and forward-only, like 0002: a database that already applied
-- 0001..0004 picks this rule up through applySqlMigrations() on the next boot,
-- and an admin's later edits to the row survive a re-run (NOT EXISTS, never an
-- update).
INSERT INTO "alert_rules" ("id", "name", "rule_type", "params", "enabled", "cadence_minutes")
SELECT gen_random_uuid(), 'MCP token reuse detected', 'mcp_token_reuse', '{"threshold": 1, "windowHours": 24}'::jsonb, true, 60
WHERE NOT EXISTS (
  SELECT 1 FROM "alert_rules" existing WHERE existing."rule_type" = 'mcp_token_reuse'
);
