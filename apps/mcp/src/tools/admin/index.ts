import type { RegisteredTool } from '../registry';
import { alertTools } from './alerts';
import { channelTools } from './channels';
import { grantTools } from './grants';
import { jobTools } from './jobs';
import { modelPolicyTools } from './model-policy';
import { roleTools } from './roles';
import { settingsTools } from './settings';

/**
 * Every `admin_*` tool (docs/mcp/DESIGN.md 4.2). All need a live ORG_ADMIN and their admin
 * scope; there is deliberately no hook-token mint, no approve-all and no webhook channel.
 */
export const tools: readonly RegisteredTool[] = [
  ...settingsTools,
  ...alertTools,
  ...modelPolicyTools,
  ...jobTools,
  ...channelTools,
  ...roleTools,
  ...grantTools,
];
