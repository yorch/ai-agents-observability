import { guardedPost, type SendGuardOptions } from './guard';
import type { AlertPayload } from './payload';

// Generic webhook channel: POST the aggregate payload as JSON. The target is
// re-validated (scheme, port, resolved addresses) at send time; see guard.ts.
export async function sendWebhook(
  url: string,
  payload: AlertPayload,
  guard?: SendGuardOptions,
): Promise<void> {
  if (!url) {
    throw new Error('webhook channel: missing url');
  }
  await guardedPost('webhook', 'webhook', url, payload, guard);
}
