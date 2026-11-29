// The `me_*` read tools (docs/mcp/DESIGN.md 4.2). Every handler calls named reads from
// packages/queries; none inlines Prisma or SQL.

import type { RegisteredTool } from '../../registry';
import { meGetAuditLogTool } from './audit';
import { meGetInsightsTool } from './insights';
import { meGetPrivacySettingsTool, meListCliTokensTool } from './privacy';
import { meGetProfileTool } from './profile';
import { meGetPullRequestTool, meListPullRequestsTool } from './pull-requests';
import { meGetReportTool } from './report';
import { meSearchTranscriptsTool } from './search';
import { meGetSessionTool, meListSessionsTool } from './sessions';
import { meGetSessionTranscriptTool } from './transcript';
import { meGetTrendsTool } from './trends';
import { meGetUsageSummaryTool } from './usage';

export const tools: readonly RegisteredTool[] = [
  meGetProfileTool,
  meGetUsageSummaryTool,
  meListSessionsTool,
  meGetSessionTool,
  meGetSessionTranscriptTool,
  meSearchTranscriptsTool,
  meGetInsightsTool,
  meGetTrendsTool,
  meGetReportTool,
  meListPullRequestsTool,
  meGetPullRequestTool,
  meGetAuditLogTool,
  meGetPrivacySettingsTool,
  meListCliTokensTool,
];
