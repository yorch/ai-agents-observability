import type { RedactionRule } from './types';

// Matches PEM private key blocks (RSA, EC, OPENSSH, bare PRIVATE KEY, PGP PRIVATE KEY BLOCK).
// Two passes instead of `BEGIN[\s\S]*?END`: with many BEGIN lines and no END, that pattern
// scans to the end of the text once per BEGIN.
const BEGIN = /-----BEGIN (?:[A-Z ]{1,32} )?PRIVATE KEY(?: BLOCK)?-----/g;
const END = /-----END (?:[A-Z ]{1,32} )?PRIVATE KEY(?: BLOCK)?-----/g;

export const privateKeyRule: RedactionRule = {
  apply(text) {
    const begin = new RegExp(BEGIN);
    const end = new RegExp(END);
    let result = '';
    let done = 0;
    for (let b = begin.exec(text); b !== null; b = begin.exec(text)) {
      end.lastIndex = begin.lastIndex;
      if (end.exec(text) === null) {
        break;
      }
      result += `${text.slice(done, b.index)}[REDACTED:private-key]`;
      done = end.lastIndex;
      begin.lastIndex = done;
    }
    return { text: result + text.slice(done), triggered: done > 0 };
  },
  name: 'private-key',
};
