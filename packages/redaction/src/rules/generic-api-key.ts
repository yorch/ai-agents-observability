import { makeRule, type RedactionRule } from './types';

// `sk-` also ends words (task-, disk-). A letter before it is fine when it ends an escape: `%3D`,
// `\\n`, or a terminal colour.
const START = String.raw`(?:(?<![A-Za-z0-9])|(?<=%[0-9A-Fa-f]{2}|\\[nrt]|\[[\d;]{0,12}m))`;

const PATTERNS = [
  // sk- (OpenAI), sk_live_/sk_test_/pk_live_/rk_live_ (Stripe). At least 20 characters, to
  // avoid flagging short test/example values.
  `${START}(?:sk|pk|rk)[-_](?:live_|test_)?[A-Za-z0-9]{20,}`,
  // Anthropic, OpenAI project/service/admin, OpenRouter: the body has dashes and underscores.
  `${START}sk-(?:ant|proj|svcacct|admin|or)-[A-Za-z0-9_-]{20,}`,
  // This product: hook and browser refresh tokens (cct_), MCP refresh tokens (mcr_).
  '(?:cct|mcr)_[A-Za-z0-9_-]{20,}',
  // GitLab, Google, npm, Hugging Face, SendGrid.
  'glpat-[A-Za-z0-9_-]{20,}',
  'GOCSPX-[A-Za-z0-9_-]{20,}',
  'AIza[A-Za-z0-9_-]{35}',
  'npm_[A-Za-z0-9]{36}',
  'hf_[A-Za-z0-9]{30,}',
  'SG\\.[A-Za-z0-9_-]{16,}\\.[A-Za-z0-9_-]{16,}',
  // The full RFC 6750 token alphabet.
  '[Bb]earer [A-Za-z0-9._~+/-]{20,}=*',
];

const prefixed = makeRule('generic-api-key', new RegExp(PATTERNS.join('|'), 'g'));

// `Authorization: Basic <base64 of user:password>`. "Basic" is also a word, so the value counts
// only when it decodes to text with a colon.
const BASIC = /\b([Bb]asic )([A-Za-z0-9+/]{6,4096}={0,2})/g;

function isBasicCredentials(encoded: string): boolean {
  try {
    const text = atob(encoded);
    // biome-ignore lint/suspicious/noControlCharactersInRegex: control characters mean it is not text.
    return text.includes(':') && !/[\x00-\x1f\x7f]/.test(text);
  } catch {
    return false;
  }
}

export const genericApiKeyRule: RedactionRule = {
  apply(text) {
    const result = prefixed.apply(text);
    let { triggered } = result;
    const redacted = result.text.replace(BASIC, (match, scheme: string, encoded: string) => {
      if (!isBasicCredentials(encoded)) {
        return match;
      }
      triggered = true;
      return `${scheme}[REDACTED:generic-api-key]`;
    });
    return { text: redacted, triggered };
  },
  name: 'generic-api-key',
};
