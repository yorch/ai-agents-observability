import { McpToolError } from '../server/errors';

/**
 * Opaque, signed pagination cursors (docs/mcp/DESIGN.md 4.1).
 *
 * A cursor carries a tool-defined keyset payload and an HMAC-SHA256 tag over
 * (version, user, tool, args hash, expiry, payload). The key is HKDF-derived from
 * `MCP_HMAC_KEY` with the domain string "cursor", so it is never shared with another
 * purpose. Binding the tag to the user, the tool and the hash of the arguments (minus
 * `cursor` and `limit`) means a cursor cannot be forged, replayed by another user,
 * moved to another tool, or reused with different filters. Any failure is
 * `invalid_input`: tampering is indistinguishable from a stale cursor on purpose.
 */

const VERSION = 'v1';
const CURSOR_HKDF_INFO = 'cursor';
/** next_cursor is an `idString()` (max 512); leave headroom for the tag. */
export const MAX_CURSOR_CHARS = 500;
export const CURSOR_TTL_MS = 60 * 60_000;

const encoder = new TextEncoder();
const decoder = new TextDecoder();

export type CursorBinding = { userId: string; tool: string; argsHash: string };

export type CursorCodec = {
  encode(payload: unknown, bind: CursorBinding, now?: Date): Promise<string>;
  decode<T = unknown>(token: string, bind: CursorBinding, now?: Date): Promise<T>;
};

function b64urlEncode(bytes: Uint8Array): string {
  let s = '';
  for (const b of bytes) {
    s += String.fromCharCode(b);
  }
  return btoa(s).replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '');
}

function b64urlDecode(text: string): Uint8Array<ArrayBuffer> {
  if (!/^[A-Za-z0-9_-]*$/.test(text)) {
    throw new Error('not base64url');
  }
  const padded = text.replaceAll('-', '+').replaceAll('_', '/');
  const bin = atob(padded + '='.repeat((4 - (padded.length % 4)) % 4));
  const out = new Uint8Array(new ArrayBuffer(bin.length));
  for (let i = 0; i < bin.length; i++) {
    out[i] = bin.charCodeAt(i);
  }
  return out;
}

/** HKDF-SHA256(ikm = root secret, salt = empty, info = domain string) -> 32 bytes. */
export async function deriveKey(rootSecret: string, info: string): Promise<CryptoKey> {
  const ikm = await crypto.subtle.importKey('raw', encoder.encode(rootSecret), 'HKDF', false, [
    'deriveBits',
  ]);
  const bits = await crypto.subtle.deriveBits(
    { hash: 'SHA-256', info: encoder.encode(info), name: 'HKDF', salt: new Uint8Array(0) },
    ikm,
    256,
  );
  return crypto.subtle.importKey('raw', bits, { hash: 'SHA-256', name: 'HMAC' }, false, [
    'sign',
    'verify',
  ]);
}

function macInput(bind: CursorBinding, exp: number, payloadB64: string): Uint8Array<ArrayBuffer> {
  // Length-free but unambiguous: fields are joined with a separator that cannot occur
  // in a base64url payload, and user/tool/args are ids/hex without it.
  return encoder.encode(
    [VERSION, bind.userId, bind.tool, bind.argsHash, String(exp), payloadB64].join('\n'),
  );
}

export function createCursorCodec(rootSecret: string): CursorCodec {
  let keyPromise: Promise<CryptoKey> | null = null;
  const key = () => {
    keyPromise ??= deriveKey(rootSecret, CURSOR_HKDF_INFO);
    return keyPromise;
  };
  const invalid = () => new McpToolError('invalid_input', 'invalid or expired cursor');

  return {
    async decode<T>(token: string, bind: CursorBinding, now: Date = new Date()): Promise<T> {
      try {
        if (typeof token !== 'string' || token.length === 0 || token.length > 2048) {
          throw new Error('bad length');
        }
        const parts = token.split('.');
        if (parts.length !== 3 || parts[0] !== VERSION) {
          throw new Error('bad shape');
        }
        const [, body, tag] = parts as [string, string, string];
        const dot = body.indexOf('~');
        if (dot < 1) {
          throw new Error('bad body');
        }
        const exp = Number(body.slice(0, dot));
        const payloadB64 = body.slice(dot + 1);
        if (!Number.isSafeInteger(exp)) {
          throw new Error('bad exp');
        }
        const ok = await crypto.subtle.verify(
          'HMAC',
          await key(),
          b64urlDecode(tag),
          macInput(bind, exp, payloadB64),
        );
        if (!ok || exp <= now.getTime()) {
          throw new Error('rejected');
        }
        return JSON.parse(decoder.decode(b64urlDecode(payloadB64))) as T;
      } catch {
        throw invalid();
      }
    },

    async encode(payload: unknown, bind: CursorBinding, now: Date = new Date()): Promise<string> {
      const exp = now.getTime() + CURSOR_TTL_MS;
      const payloadB64 = b64urlEncode(encoder.encode(JSON.stringify(payload)));
      const tag = new Uint8Array(
        await crypto.subtle.sign('HMAC', await key(), macInput(bind, exp, payloadB64)),
      );
      const token = `${VERSION}.${exp}~${payloadB64}.${b64urlEncode(tag)}`;
      if (token.length > MAX_CURSOR_CHARS) {
        // A programming error in the tool (payload too large), never user-triggered.
        throw new McpToolError('internal', 'cursor payload too large');
      }
      return token;
    },
  };
}
