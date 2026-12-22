import type {
  AlertRuleType,
  ConfigurableJobName,
  MaintenanceJobName,
} from '@ai-agents-observability/schemas';

/** One line per job on `/admin/jobs`: what it does and what running it costs or changes. */
export const JOB_DESCRIPTIONS: Record<ConfigurableJobName | MaintenanceJobName, string> &
  Record<string, string> = {
  'backfill-redaction':
    'Corrects which old sessions are marked as containing a secret. Run once after upgrading from 3.3.0 or earlier, before turning on the secret-exposure alert.',
  'backfill-session-ends':
    'Corrects the end time of old sessions, which was too early. Run once after upgrading from 3.3.0 or earlier.',
  'compute-cost-attribution': 'Splits the cost of each agent turn across the tools it called.',
  'compute-effectiveness': 'Scores friction and shape for recent sessions.',
  'compute-subject-scores': 'Scores skills and MCP servers for the comparison panels.',
  'compute-trajectory-scores': 'Scores how each session progressed, step by step.',
  'evaluate-alerts':
    'Checks every alert rule and sends notifications. Disabled means no alerts, security ones included.',
  'index-transcripts': 'Makes new transcripts searchable.',
  'judge-sessions': 'Sends a sample of transcripts to a paid model for grading.',
  'link-turn-events': 'Links each tool call to the agent turn that made it.',
  'reconcile-cost': 'Compares estimated cost with the vendor invoice.',
  'refresh-caggs': 'Rebuilds the daily totals behind the dashboards, for example after an import.',
  'repair-claude-usage':
    'Reports Claude Code usage that hooks up to 3.3.0 counted more than once, and what correcting it does to cost. Changes nothing.',
  'repair-claude-usage-apply':
    'Deletes the surplus usage the report found and recomputes cost. Read the report and back up the database first.',
  'reprice-events':
    'Reports what applying the current prices to past usage would change. Changes nothing.',
  'reprice-events-apply':
    'Overwrites past cost with the current prices. Read the report and back up the database first.',
  'run-deletions': 'Erases the data of people who asked for deletion.',
  'send-report-digest': 'Sends the weekly totals to every enabled alert channel.',
  'sweep-abandoned': 'Closes sessions that stopped sending events.',
  'sweep-auth-tokens': 'Removes long-expired sign-in tokens.',
  'sweep-retention': 'Permanently deletes transcripts older than their retention period.',
  'sweep-scratch': 'Removes temporary files.',
  'sweep-stale-hosts': 'Reports machines that stopped sending data.',
  'sync-jira': 'Fetches issue details from Jira.',
  'sync-teams': 'Updates teams and members from GitHub.',
};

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
