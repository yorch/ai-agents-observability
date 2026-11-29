import { guardedPost, type SendGuardOptions } from './guard';
import type { AlertPayload } from './payload';

// Slack incoming-webhook channel. Posts a single aggregate text line — no
// individual-identifying data (the payload itself is aggregate-only). The URL is
// pinned to https://hooks.slack.com/services/... and re-checked at send time.
export async function sendSlack(
  webhookUrl: string,
  payload: AlertPayload,
  guard?: SendGuardOptions,
): Promise<void> {
  if (!webhookUrl) {
    throw new Error('slack channel: missing webhookUrl');
  }
  const emoji = payload.severity === 'critical' ? ':rotating_light:' : ':warning:';
  const text = `${emoji} *${payload.ruleName}* (${payload.severity})\n${payload.description}\n<${payload.url}|Open org dashboard>`;
  await guardedPost('slack_webhook', 'slack', webhookUrl, { text }, guard);
}
