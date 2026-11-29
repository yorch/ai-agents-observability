import type { RegisteredTool } from '../registry';
import {
  teamGetMetricsTool,
  teamGetOverviewTool,
  teamGetReportTool,
  teamGetTrendsTool,
  teamListTool,
} from './aggregate';
import {
  teamGetMemberTool,
  teamGetRosterTool,
  teamGetSessionTool,
  teamListActiveSessionsTool,
  teamListSessionsTool,
} from './individual';
import { teamGetMemberSessionTranscriptTool } from './transcript';

/** Every `team_*` tool in the catalogue (design 4.2), in catalogue order. */
export const tools: readonly RegisteredTool[] = [
  teamListTool,
  teamGetOverviewTool,
  teamGetMetricsTool,
  teamGetTrendsTool,
  teamGetReportTool,
  teamGetRosterTool,
  teamListSessionsTool,
  teamGetMemberTool,
  teamGetSessionTool,
  teamGetMemberSessionTranscriptTool,
  teamListActiveSessionsTool,
];
