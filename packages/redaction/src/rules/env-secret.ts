import type { RedactionRule } from './types';

// Matches KEY=value where the key ends in _KEY, _TOKEN, _SECRET, or _PASSWORD (any case), or in
// PASSWORD, PASSWD or PASSPHRASE in capitals (`PGPASSWORD`).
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
const VALUE = String.raw`(?:${QUOTED}|(?:\\?["'][\w+/$-])?[^\s"'\\]+|\\?["'][\w+/$-])`;
const ASSIGNMENT = new RegExp(`(?<=[A-Z0-9])(_(?:KEY|TOKEN|SECRET|PASSWORD)=)(${VALUE})`, 'gi');
const PASSWORD_ASSIGNMENT = new RegExp(`(PASS(?:WORD|WD|PHRASE)=)(${VALUE})`, 'g');

// `--password x`, `--db-password=x`. Values as in FIELD.
const PASSWORD_OPTION = new RegExp(
  String.raw`(--(?:[a-z]{1,32}-){0,3}(?:password|passwd|passphrase)(?:=|[ \t]{1,8}))(${VALUE})`,
  'g',
);
// The `-u user:password` of a curl command, also attached (`-uuser:password`) or behind other
// short options (`-su`). The callback checks for the curl.
const USER_OPTION =
  /(\s(?:-[a-zA-Z]{0,8}u\s{0,8}|--(?:proxy-)?user(?:=|\s{1,8}))(?:\\?["'])?([^\s:"'\\[\]]{1,256}):)([^\s"'\\]{1,512})/g;
const CURL_LOOKBACK = 2048;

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

// `$NAME`, `${NAME}`, `$(command)`, `${{ secrets.NAME }}`, `process.env.NAME`: where a secret is
// read from. A `$` with other text may be the start of a real password.
const REFERENCE =
  /^(?:\$[A-Z_][A-Z0-9_]*|\$\{[A-Za-z_]\w*\}?|\$\{\{\s*[\w.]*\s*(?:\}\})?|\$\((?!echo|printf)[^)]*\)?|(?:process\.env|import\.meta\.env|Deno\.env|Bun\.env|os\.environ|os\.getenv|env)(?:[.[(]\w{0,64}){1,3}[;,)\]!?]{0,3})$/;

function isReference(value: string): boolean {
  return value.length <= 256 && REFERENCE.test(value);
}

// Names that end in KEY but name a database or cache key.
const DATA_KEY = /(?:^|_)(?:PRIMARY|FOREIGN|PARTITION|SORT|CLUSTER|UNIQUE|COMPOSITE|CACHE)_KEY$/i;

function isDataKey(name: string, value: string): boolean {
  return DATA_KEY.test(name) && /^[A-Za-z_.:-]*$/.test(value);
}

// `$PWD` and `$OLDPWD` are directories, and so is a `pwd` field with a path in it.
function isWorkingDirectory(name: string, value: string): boolean {
  return /^(?:OLD)?PWD$/i.test(name) && /^(?:~|\.{0,2}\/|[A-Za-z]:(?:[\\/]|$))/.test(value);
}

const unquote = (value: string) => value.replace(/^\\?["']/, '').replace(/\\?["']$/, '');

/** The name that ends where `text` is at `offset`. Bounded: this runs once per match. */
function nameBefore(text: string, offset: number): string {
  return text.slice(Math.max(0, offset - 64), offset).match(/[A-Za-z0-9_-]*$/)?.[0] ?? '';
}

/** Help text after an option: `--password string`, `--password DB_PASSWORD`, `--password is ...`. */
function isOptionHelp(value: string): boolean {
  return (
    /^[A-Z][A-Z_]*[.,;:)\]]?$/.test(value) ||
    /^[a-z]{1,5}[.,;:)]?$/.test(value) ||
    /^(?:--?[a-z]|(?:options?|flags?|arguments?|parameters?|prompts?|fields?|instead|requires?|should|cannot|without)\b)/.test(
      value,
    )
  );
}

/** Whether the command on the line up to `offset` is a curl one. */
function inCurl(text: string, offset: number): boolean {
  const before = text.slice(Math.max(0, offset - CURL_LOOKBACK), offset);
  const line = before.split(/(?<!\\)\r?\n/).at(-1) ?? '';
  return /\bcurl\b/.test(line);
}

/**
 * Whether `value`, stored under `name`, looks like a secret rather than a label, code or a URL
 * (the URL rules redact only its credentials).
 */
export function isSecretField(name: string, value: string): boolean {
  if (/\s|:\/\//.test(value) || PLACEHOLDER.test(value) || isWorkingDirectory(name, value)) {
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
    const hide = (before: string) => {
      triggered = true;
      return `${before}[REDACTED:env-secret]`;
    };
    const assigned = text
      .replace(ASSIGNMENT, (match, keyPart: string, raw: string, offset: number) => {
        const value = unquote(raw);
        const name = `${nameBefore(text, offset)}${keyPart.slice(0, -1)}`;
        return isReference(value) || isDataKey(name, value) ? match : hide(keyPart);
      })
      .replace(PASSWORD_ASSIGNMENT, (match, keyPart: string, raw: string) => {
        const value = unquote(raw);
        return value.length < 4 || PLACEHOLDER.test(value) ? match : hide(keyPart);
      })
      .replace(PASSWORD_OPTION, (match, option: string, raw: string) => {
        const value = unquote(raw);
        const help = raw === value && !option.endsWith('=') && isOptionHelp(value);
        return help || value.length < 4 || PLACEHOLDER.test(value) ? match : hide(option);
      })
      .replace(
        USER_OPTION,
        (match, before: string, user: string, password: string, offset, all) => {
          const ids = /^\d+$/.test(user) && /^\d+$/.test(password);
          return ids || PLACEHOLDER.test(password) || !inCurl(all, offset) ? match : hide(before);
        },
      );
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
        const name = `${nameBefore(assigned, offset)}${keyword}`;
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
