import { isFilePath, shannonEntropy } from '../entropy';
import type { RedactionRule } from './types';

// Catch-all for unknown token formats: long high-entropy base64 (>=32 chars)
// or hex (>=64 chars) strings. Hex minimum is 64 to avoid false-positives on
// 40-char git SHA-1 hashes common in transcripts. Base64 minimum is 32 since
// git hashes don't appear in base64. The entropy gate filters out low-entropy
// repeats: base64 uses 4.5 (close to the max for 64-symbol alphabets), hex uses
// 3.5 (close to the max for 16-symbol alphabets, which is log2(16) = 4.0).
// Runs after structural rules so known tokens get their specific class marker
// instead of this generic one.
const BASE64_RE = /(?<![A-Za-z0-9+/=])[A-Za-z0-9+/=]{32,}(?![A-Za-z0-9+/=])/g;
const HEX_RE = /(?<![A-Fa-f0-9])[A-Fa-f0-9]{64,}(?![A-Fa-f0-9])/g;
const BASE64_ENTROPY_THRESHOLD = 4.5;
const HEX_ENTROPY_THRESHOLD = 3.5;
// A random string of 32 to 39 characters often scores under 4.5, just for being short. For
// those a lower bar applies when the string also mixes cases and digits, as random ones do,
// and has no slash, which would make it a path.
const SHORT_LENGTH = 40;
const SHORT_ENTROPY_THRESHOLD = 4.25;

function isRandomBase64(s: string): boolean {
  const entropy = shannonEntropy(s);
  return (
    entropy >= BASE64_ENTROPY_THRESHOLD ||
    (s.length < SHORT_LENGTH &&
      entropy >= SHORT_ENTROPY_THRESHOLD &&
      /[a-z]/.test(s) &&
      /[A-Z]/.test(s) &&
      /\d/.test(s) &&
      !s.includes('/'))
  );
}

export const highEntropySecretRule: RedactionRule = {
  apply(text) {
    let triggered = false;
    let result = text.replace(BASE64_RE, (match) => {
      if (isRandomBase64(match) && !isFilePath(match)) {
        triggered = true;
        return '[REDACTED:high-entropy-secret]';
      }
      return match;
    });
    result = result.replace(HEX_RE, (match) => {
      if (shannonEntropy(match) >= HEX_ENTROPY_THRESHOLD) {
        triggered = true;
        return '[REDACTED:high-entropy-secret]';
      }
      return match;
    });
    return { text: result, triggered };
  },
  name: 'high-entropy-secret',
};
