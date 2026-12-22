import { makeRule } from './types';

const PATTERNS = [
  // sk- (OpenAI), sk_live_/sk_test_/pk_live_/rk_live_ (Stripe). At least 20 characters, to
  // avoid flagging short test/example values.
  '(?:sk|pk|rk)[-_](?:live_|test_)?[A-Za-z0-9]{20,}',
  // Anthropic, OpenAI project/service/admin, OpenRouter: the body has dashes and underscores.
  'sk-(?:ant|proj|svcacct|admin|or)-[A-Za-z0-9_-]{20,}',
  // This product: hook and browser refresh tokens (cct_), MCP refresh tokens (mcr_).
  '(?:cct|mcr)_[A-Za-z0-9_-]{20,}',
  // GitLab, Google, npm, Hugging Face, SendGrid.
  'glpat-[A-Za-z0-9_-]{20,}',
  'AIza[A-Za-z0-9_-]{35}',
  'npm_[A-Za-z0-9]{36}',
  'hf_[A-Za-z0-9]{30,}',
  'SG\\.[A-Za-z0-9_-]{16,}\\.[A-Za-z0-9_-]{16,}',
  // The full RFC 6750 token alphabet.
  '[Bb]earer [A-Za-z0-9._~+/-]{20,}=*',
];

export const genericApiKeyRule = makeRule('generic-api-key', new RegExp(PATTERNS.join('|'), 'g'));
