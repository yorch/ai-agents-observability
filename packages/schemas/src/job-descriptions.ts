import type { ConfigurableJobName } from './jobs';

/**
 * What each job does, in the words an admin reads before starting or switching it: on
 * `/admin/jobs` (the row and its confirmation) and in the approval an MCP client asks for.
 *
 * This is the ONE place for that text. A job that deletes, overwrites or sends anything also
 * needs an entry in `RUN_WARNINGS`, which makes the web page ask before running it.
 */
export const JOB_DESCRIPTIONS: Record<ConfigurableJobName, string> & Record<string, string> = {
  'backfill-redaction': 'Marks old transcripts that contain redacted secrets.',
  'backfill-session-ends': 'Corrects the end time of old sessions.',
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
  'repair-claude-usage': 'Reports usage that was counted twice. Changes nothing.',
  'repair-claude-usage-apply': 'Removes usage that was counted twice and recomputes cost.',
  'reprice-events': 'Reports what repricing history would change. Changes nothing.',
  'reprice-events-apply': 'Rewrites historical cost with the current prices.',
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

/** Runs that delete or send something: what happens, said before anyone starts one. */
const RUN_WARNINGS: Record<string, string> = {
  'evaluate-alerts': 'This checks the alert rules and sends new alerts to every enabled channel.',
  'judge-sessions':
    'This sends a sample of developer transcripts to a paid model for grading. The model provider charges for it.',
  'send-report-digest':
    'This sends the weekly totals (sessions and cost) to every enabled alert channel now.',
  'sweep-retention':
    'This permanently deletes the transcripts that are past their retention period. It cannot be undone.',
};

/** The warning to confirm before a manual run, or null for a run that deletes and sends nothing. */
export function jobRunWarning(jobName: string): string | null {
  return Object.hasOwn(RUN_WARNINGS, jobName) ? (RUN_WARNINGS[jobName] as string) : null;
}

/** What one manual run does. Every job has a text; the consequential ones have the warning. */
export function describeJobRun(jobName: string): string {
  return jobRunWarning(jobName) ?? JOB_DESCRIPTIONS[jobName] ?? 'This job has no description.';
}

/** What a schedule change of a consequential job means, or null for the other jobs. */
export function jobScheduleWarning(jobName: string, enabled: boolean): string | null {
  switch (jobName) {
    case 'evaluate-alerts':
      return enabled
        ? 'This changes when alerts, including security alerts, are checked and sent.'
        : 'Disabling evaluate-alerts stops every alert, including security alerts.';
    case 'judge-sessions':
      return enabled
        ? 'While judge-sessions is enabled it sends developer transcripts to a paid model.'
        : null;
    case 'send-report-digest':
      return enabled
        ? 'While send-report-digest is enabled it sends the weekly totals to every enabled alert channel once a week.'
        : null;
    case 'sweep-retention':
      return enabled
        ? 'While sweep-retention is enabled it permanently deletes transcripts past their retention period.'
        : 'Disabling sweep-retention keeps transcripts past their retention period.';
    default:
      return null;
  }
}
