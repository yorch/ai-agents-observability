// The `me_*` read tools that have a complete named-query path (docs/mcp/DESIGN.md 4.2).
// Not offered yet, each for a stated reason (see the M20 report): me_get_profile,
// me_get_audit_log, me_search_transcripts, me_get_session_transcript.

import type { RegisteredTool } from '../../registry';
import { meGetInsightsTool } from './insights';
import { meGetPrivacySettingsTool, meListCliTokensTool } from './privacy';
import { meGetPullRequestTool, meListPullRequestsTool } from './pull-requests';
import { meGetReportTool } from './report';
import { meGetSessionTool, meListSessionsTool } from './sessions';
import { meGetTrendsTool } from './trends';
import { meGetUsageSummaryTool } from './usage';

export const tools: readonly RegisteredTool[] = [
  meGetUsageSummaryTool,
  meListSessionsTool,
  meGetSessionTool,
  meGetInsightsTool,
  meGetTrendsTool,
  meGetReportTool,
  meListPullRequestsTool,
  meGetPullRequestTool,
  meGetPrivacySettingsTool,
  meListCliTokensTool,
];
