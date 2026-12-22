import { createHmac } from 'node:crypto';

/**
 * A stable UUID (v4 layout) for `value`, keyed with the server's signing key so
 * nobody else can compute it. `domain` separates unrelated uses.
 */
export function keyedUuid(domain: string, value: string): string {
  const key = process.env.JWT_ED25519_PRIVATE_KEY;
  if (!key) {
    throw new Error('JWT_ED25519_PRIVATE_KEY env var is not set');
  }
  const bytes = createHmac('sha256', key).update(`${domain}\0${value}`).digest().subarray(0, 16);
  bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x40;
  bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80;
  const h = bytes.toString('hex');
  return [h.slice(0, 8), h.slice(8, 12), h.slice(12, 16), h.slice(16, 20), h.slice(20)].join('-');
}
