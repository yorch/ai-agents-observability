import type { RedactionRule } from './types';

// Matches KEY=value where the key ends in _KEY, _TOKEN, _SECRET, or _PASSWORD.
// Handles bare, double-quoted, and single-quoted values; preserves the key name.
// The match starts at that ending, not at the start of the name, so a long alphanumeric run
// (base64 blobs, minified code, hashes — common in transcripts) costs nothing.
//
// A bare value ends at a quote or a backslash: text that is itself inside a quoted string
// must not lose the closing quote. A quote that never closes hides nothing after it.
const QUOTED = [
  String.raw`"(?:[^"\\]|\\[\s\S]){0,16384}"`,
  // Quotes escaped once, as in a JSON string inside other text.
  String.raw`\\"(?:[^"\\]|\\\\(?:\\")?){0,16384}\\"`,
  "'[^']{0,16384}'",
].join('|');
const ASSIGNMENT = new RegExp(
  String.raw`(?<=[A-Z0-9])(_(?:KEY|TOKEN|SECRET|PASSWORD)=)(?:${QUOTED}|(?:\\?["'][\w+/$-])?[^\s"'\\]+|\\?["'][\w+/$-])`,
  'gi',
);

// `password: x`, `"api_key": "x"`, `clientSecret = 'x'`: a field whose name ends in one of these.
const PASSWORD_NAME = 'password|passwd|passphrase|pwd';
const SECRET_NAME =
  'secret|(?:api|access|secret|private|encryption|signing|master|account)[_-]?key|(?:access|refresh|auth|bearer|api|bot|id)[_-]?token|token';
const FIELD_NAME = new RegExp(`(?:${PASSWORD_NAME}|${SECRET_NAME})$`, 'i');
const PASSWORD_FIELD = new RegExp(`(?:${PASSWORD_NAME})$`, 'i');
const ENV_NAME = /^[A-Z][A-Z0-9_]*(?:_KEY|_TOKEN|_SECRET|_PASSWORD)$/;
// Starts at the last word of the name; the callback reads the rest (`client` in `clientSecret`)
// and decides. An optional prefix in the pattern would be tried at every word of the text.
const FIELD = new RegExp(
  String.raw`(pass(?:word|wd|phrase)|pwd|secret|key|token)((?:\\?["'])?\s{0,8}(?::|=>|=)\s{0,8})(?:"((?:[^"\\\r\n]|\\.){1,512})"|\\"((?:[^"\\\r\n]|\\\\(?:\\")?){1,512})\\"|'([^'\\\r\n]{1,512})'|([^\s"'\\,;(){}[\]<>$${'`'}]{6,512})(?![(\w]))`,
  'gi',
);

// Values that stand for a secret rather than being one: types, placeholders, references.
const PLACEHOLDER =
  /^(?:string|str|text|password|passwd|passphrase|secret|token|null|none|nil|undefined|true|false|required|optional|hidden|changeme|example|redacted|x+|\*+|\.+|-+)$|^[<$%{]|\[REDACTED:|^(?:process\.env|import\.meta|os\.environ|env)\b/i;

/**
 * Whether `value`, stored under `name`, looks like a secret rather than a label, code or a URL
 * (the URL rules redact only its credentials).
 */
export function isSecretField(name: string, value: string): boolean {
  if (/\s|:\/\//.test(value) || PLACEHOLDER.test(value)) {
    return false;
  }
  if (PASSWORD_FIELD.test(name)) {
    return value.length >= 4;
  }
  if (!FIELD_NAME.test(name) && !ENV_NAME.test(name)) {
    return false;
  }
  // A bare "token" is also a word for a parser symbol, a design value or a page cursor.
  const minimum = /(?:^|[^A-Za-z])token$|[a-z]Token$/.test(name) ? 16 : 8;
  return value.length >= minimum && (/\d/.test(value) || value.length >= 24);
}

export const envSecretRule: RedactionRule = {
  apply(text) {
    let triggered = false;
    const assigned = text.replace(ASSIGNMENT, (_match, keyPart: string) => {
      triggered = true;
      return `${keyPart}[REDACTED:env-secret]`;
    });
    const result = assigned.replace(
      FIELD,
      (
        match,
        keyword: string,
        _separator,
        double: string | undefined,
        escaped: string | undefined,
        single: string | undefined,
        bare: string | undefined,
        offset: number,
      ) => {
        const prefix = assigned.slice(Math.max(0, offset - 64), offset).match(/[A-Za-z0-9_-]*$/);
        const name = `${prefix?.[0] ?? ''}${keyword}`;
        const value = double ?? escaped ?? single ?? bare ?? '';
        // Without quotes the value may be code (`password: input`), so ask for a digit and
        // no member access.
        const code =
          bare !== undefined && (!/\d/.test(bare) || /^[A-Za-z_]\w*\.[A-Za-z_]/.test(bare));
        if (code || !isSecretField(name, value)) {
          return match;
        }
        triggered = true;
        const at = match.lastIndexOf(value);
        return `${match.slice(0, at)}[REDACTED:env-secret]${match.slice(at + value.length)}`;
      },
    );
    return { text: result, triggered };
  },
  name: 'env-secret',
};
