import { awsAccessKeyRule } from './rules/aws-access-key';
import { awsSecretKeyRule } from './rules/aws-secret-key';
import { connectionStringRule } from './rules/connection-string';
import { emailRule } from './rules/email';
import { envSecretRule, isSecretField } from './rules/env-secret';
import { genericApiKeyRule } from './rules/generic-api-key';
import { gitRemoteUrlRule } from './rules/git-remote-url';
import { githubTokenRule } from './rules/github-token';
import { highEntropySecretRule } from './rules/high-entropy-secret';
import { jwtRule } from './rules/jwt';
import { privateKeyRule } from './rules/private-key';
import { slackTokenRule } from './rules/slack-token';
import type { RedactionRule } from './rules/types';

export type { RedactionRule };

// Order matters: the structural secret rules run first so a known token inside a
// URL's userinfo is redacted with its own class before git-remote-url sees it
// (git-remote-url then skips the resulting `[REDACTED:…]` marker rather than
// clobbering it). aws-secret-key and high-entropy-secret know a secret only by its
// randomness, so they run after the rules that recognise a prefix. env-secret runs after the URL rules, which
// redact only the credentials of a URL. email runs last — a bare address never overlaps the others.
const RULES: RedactionRule[] = [
  awsAccessKeyRule,
  githubTokenRule,
  jwtRule,
  slackTokenRule,
  genericApiKeyRule,
  awsSecretKeyRule,
  privateKeyRule,
  connectionStringRule,
  gitRemoteUrlRule,
  envSecretRule,
  highEntropySecretRule,
  emailRule,
];

/** Personal data, not a credential. Nearly every session has some: commit authors, for one. */
export const PERSONAL_DATA_CLASSES: string[] = [emailRule.name];

/** Everything else is a secret, so a new rule counts as one unless it is listed above. */
export const SECRET_CLASSES: string[] = RULES.map((r) => r.name).filter(
  (name) => !PERSONAL_DATA_CLASSES.includes(name),
);

export type RedactionResult = {
  flags: string[];
  text: string;
};

/** Shorter strings cannot match any rule. */
const MIN_LENGTH = 8;

function redactText(text: string, triggered: Set<string>): string {
  let current = text;
  for (const rule of RULES) {
    const result = rule.apply(current);
    current = result.text;
    if (result.triggered) {
      triggered.add(rule.name);
    }
  }
  return current;
}

/** Index of the quote that closes the string literal opened at `open`. */
function closingQuote(json: string, open: number): number {
  for (let at = json.indexOf('"', open + 1); at !== -1; at = json.indexOf('"', at + 1)) {
    let slashes = 0;
    while (json[at - 1 - slashes] === '\\') {
      slashes++;
    }
    if (slashes % 2 === 0) {
      return at;
    }
  }
  return json.length;
}

/**
 * Redacts a JSON document string by string, on the decoded text, and leaves every other byte
 * as it was. Rules that run on the encoded line can match past the end of a string and leave
 * JSON that no longer parses, which loses the whole transcript line.
 */
function redactJson(json: string, triggered: Set<string>): string {
  const out: string[] = [];
  let done = 0;
  let previousEnd = 0;
  let key: string | null = null;
  for (let open = json.indexOf('"'); open !== -1; ) {
    const close = closingQuote(json, open);
    const isKey = /^\s*:/.test(json.slice(close + 1, close + 32));
    // The name applies to the value right after it, not to what follows a number or a brace.
    const name: string | null =
      key !== null && /^\s*:\s*$/.test(json.slice(previousEnd, open)) ? key : null;
    const literal = json.slice(open, close + 1);
    if (isKey || name !== null || literal.length >= MIN_LENGTH + 2) {
      const value = JSON.parse(literal) as string;
      let next = value.length >= MIN_LENGTH ? redactAny(value, triggered) : value;
      if (next === value && name !== null && isSecretField(name, value)) {
        next = '[REDACTED:env-secret]';
        triggered.add('env-secret');
      }
      if (next !== value) {
        out.push(json.slice(done, open), JSON.stringify(next));
        done = close + 1;
      }
      key = isKey ? value : null;
    } else {
      key = null;
    }
    previousEnd = close + 1;
    open = json.indexOf('"', close + 1);
  }
  out.push(json.slice(done));
  return out.join('');
}

function isJson(text: string): boolean {
  if (!/^\s*[{[]/.test(text)) {
    return false;
  }
  try {
    JSON.parse(text);
    return true;
  } catch {
    return false;
  }
}

function redactAny(text: string, triggered: Set<string>): string {
  return isJson(text) ? redactJson(text, triggered) : redactText(text, triggered);
}

/** Redacts plain text or one JSON document. A JSON document is still valid JSON afterwards. */
export function redact(text: string): RedactionResult {
  const triggered = new Set<string>();
  const result = redactAny(text, triggered);
  return { flags: RULES.map((r) => r.name).filter((name) => triggered.has(name)), text: result };
}

/** Fields of the known transcript formats that hold a model provider's encrypted reasoning. */
const PROVIDER_BLOB_KEYS = new Set([
  'encryptedContent',
  'encrypted_content',
  'reasoningEncryptedContent',
  'reasoningOpaque',
  'reasoning_opaque',
  'textSignature',
  'thinkingSignature',
  'thoughtSignature',
]);

/**
 * Is this field a provider's signature or an encoded file? Such a value is random by nature, so
 * `redact` replaces it, but no secret was exposed. `holder` is the object the field is in and
 * `name` the key that object is under.
 */
function isOpaqueField(key: string, holder: Record<string, unknown>, name: string): boolean {
  switch (key) {
    case 'signature':
      return holder.type === 'thinking' || name === 'anthropic' || name === 'bedrock';
    case 'data':
      return (
        holder.type === 'redacted_thinking' ||
        typeof (holder.media_type ?? holder.mimeType ?? holder.mime_type) === 'string'
      );
    case 'base64':
      return true;
    default:
      return PROVIDER_BLOB_KEYS.has(key);
  }
}

const MARKER_START = '[REDACTED:';
const MARKER_RE = /\[REDACTED:([a-z0-9-]+)\]/g;
/** A file inside a string, with the markers `redact` may have put in it. */
const DATA_URL_RE = /\bdata:[\w.+-]{1,64}\/[\w.+-]{1,64};base64,[A-Za-z0-9+/=[\]:-]*/g;
const RULE_NAMES = new Set(RULES.map((r) => r.name));

/**
 * The classes whose `[REDACTED:<class>]` markers a transcript line holds, sorted. This is how a
 * session's `redaction_flags` are made: from the stored text, because the client redacts before
 * the upload and ingest usually finds nothing left to do.
 *
 * Only the names of rules count, since anybody can write `[REDACTED:foo]`. Markers in place of
 * provider signatures and encoded files do not: with extended thinking every session has them.
 */
export function scanRedactionMarkers(line: string): string[] {
  if (!line.includes(MARKER_START)) {
    return [];
  }
  let parsed: unknown = line;
  try {
    parsed = JSON.parse(line);
  } catch {
    // Not JSON: scanned as text.
  }
  const found = new Set<string>();
  // A list and not recursion: a line is untrusted and can be nested deeper than the stack.
  const todo: { name: string; value: unknown }[] = [{ name: '', value: parsed }];
  for (let next = todo.pop(); next; next = todo.pop()) {
    const { name, value } = next;
    if (typeof value === 'string') {
      if (value.includes(MARKER_START)) {
        for (const [, marker] of value.replace(DATA_URL_RE, '').matchAll(MARKER_RE)) {
          if (marker && RULE_NAMES.has(marker)) {
            found.add(marker);
          }
        }
      }
    } else if (Array.isArray(value)) {
      for (const item of value) {
        todo.push({ name, value: item });
      }
    } else if (typeof value === 'object' && value !== null) {
      const holder = value as Record<string, unknown>;
      for (const [key, field] of Object.entries(holder)) {
        todo.push({ name: '', value: key });
        if (!isOpaqueField(key, holder, name)) {
          todo.push({ name: key, value: field });
        }
      }
    }
  }
  return [...found].sort();
}
