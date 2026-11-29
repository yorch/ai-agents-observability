import type { RegisteredTool } from '../../registry';
import { revokeCliTokenTool } from './cli-token';
import { requestDeletionTool } from './deletion';
import { submitFeedbackTool } from './feedback';
import { linkPullRequestTool, unlinkPullRequestTool } from './pr-link';
import { updatePrivacyTool } from './privacy';
import { updateProfileTool } from './profile';
import { revokeShareTool, shareSessionTool } from './share';

/** The `me_*` write tools (design 4.2). Hook-token minting and email change are NOT tools. */
export const tools: readonly RegisteredTool[] = [
  updateProfileTool,
  submitFeedbackTool,
  linkPullRequestTool,
  unlinkPullRequestTool,
  updatePrivacyTool,
  shareSessionTool,
  revokeShareTool,
  revokeCliTokenTool,
  requestDeletionTool,
];
