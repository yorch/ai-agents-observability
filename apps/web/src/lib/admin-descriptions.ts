import type { AlertRuleType } from '@ai-agents-observability/schemas';

export const RULE_DESCRIPTIONS: Record<AlertRuleType, string> = {
  autonomy_surge: 'Agents are running far longer without a person stepping in than usual.',
  budget_threshold: 'Spend in the window is over the budget you set.',
  disallowed_model: 'A model outside the allow-list was used (see Model policy).',
  high_error_rate: 'Tool calls are failing much more often than usual.',
  mcp_stepup_denied_burst: 'Someone refused many agent approval requests in a short time.',
  mcp_token_reuse: 'An old agent connection token was used again, which can mean it was stolen.',
  routing_waste: 'Expensive models are doing work a cheaper one could do.',
  secret_exposure: 'A secret was found and redacted in captured data.',
  spend_spike: 'Organization spend rose far above its recent level.',
  team_spend_spike: "One team's spend rose far above its recent level.",
  unknown_model_surge: 'Many events use a model that has no price, so their cost shows as zero.',
};

/**
 * A stored job error as one readable line. Known causes are named; anything else is its first
 * line, shortened (the full text is in the ingest logs).
 */
export function plainJobError(text: string): string {
  if (/interrupted: ingest stopped mid-run/.test(text)) {
    return 'The ingest service stopped during this run. Run it again.';
  }
  if (
    /ECONNREFUSED|ENOTFOUND|ETIMEDOUT|Unable to connect|socket connection was closed|reach quorum/i.test(
      text,
    )
  ) {
    return 'Could not reach a service this job needs (database, object storage or an outside API). Check the ingest logs.';
  }
  if (/NoSuchBucket|AccessDenied|InvalidAccessKeyId|SignatureDoesNotMatch/.test(text)) {
    return 'The object storage refused the request. Check the bucket name and keys on the ingest service.';
  }
  // Prisma errors open with blank lines and an "Invalid `x()` invocation" preamble.
  const lines = text
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l !== '');
  if (lines[0]?.startsWith('Invalid `')) {
    return 'A database query failed. Check the ingest logs.';
  }
  const first = lines[0] ?? 'No details recorded.';
  return first.length > 300 ? `${first.slice(0, 299)}…` : first;
}
