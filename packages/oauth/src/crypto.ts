// Portable primitives (WebCrypto only: runs on Node 24 and Bun, no node:crypto).

const encoder = new TextEncoder();

export function base64UrlEncode(bytes: Uint8Array): string {
  let bin = '';
  for (const b of bytes) {
    bin += String.fromCharCode(b);
  }
  return btoa(bin).replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '');
}

/** `bytes` random bytes, base64url. 32 bytes = 256 bits = 43 chars. */
export function randomToken(bytes = 32): string {
  return base64UrlEncode(crypto.getRandomValues(new Uint8Array(bytes)));
}

async function sha256Bytes(input: string): Promise<Uint8Array> {
  return new Uint8Array(await crypto.subtle.digest('SHA-256', encoder.encode(input)));
}

/** sha256 as lowercase hex: how codes, refresh tokens and confirm tokens are stored. */
export async function sha256Hex(input: string): Promise<string> {
  const bytes = await sha256Bytes(input);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

export async function sha256Base64Url(input: string): Promise<string> {
  return base64UrlEncode(await sha256Bytes(input));
}

/**
 * Constant-time string equality. Runs over the longer of the two inputs and folds
 * the length difference into the result, so neither the content nor the position
 * of the first mismatch is observable through timing.
 */
export function constantTimeEqual(a: string, b: string): boolean {
  const x = encoder.encode(a);
  const y = encoder.encode(b);
  let diff = x.length ^ y.length;
  const n = Math.max(x.length, y.length);
  for (let i = 0; i < n; i++) {
    diff |= (x[i] ?? 0) ^ (y[i] ?? 0);
  }
  return diff === 0;
}

/** Same, but a missing stored value never matches (and still costs one comparison). */
export function constantTimeEqualOpt(a: string | null | undefined, b: string): boolean {
  if (a === null || a === undefined) {
    constantTimeEqual(b, b);
    return false;
  }
  return constantTimeEqual(a, b);
}
