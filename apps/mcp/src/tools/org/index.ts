import type { RegisteredTool } from '../registry';
import {
  orgGetMetricsTool,
  orgGetOverviewTool,
  orgGetReportTool,
  orgListTeamsTool,
  orgSimulateModelRoutingTool,
} from './aggregate';
import {
  orgCompareSessionsTool,
  orgGetSessionTool,
  orgGetSessionTranscriptTool,
  orgSearchSessionsTool,
  orgSearchTranscriptsTool,
} from './sessions';

export { configureTranscriptSource } from './transcripts';

/** Every `org_*` tool in the catalogue (design 4.2), in catalogue order. */
export const tools: readonly RegisteredTool[] = [
  orgGetOverviewTool,
  orgGetMetricsTool,
  orgGetReportTool,
  orgListTeamsTool,
  orgSimulateModelRoutingTool,
  orgSearchSessionsTool,
  orgSearchTranscriptsTool,
  orgGetSessionTool,
  orgCompareSessionsTool,
  orgGetSessionTranscriptTool,
];
