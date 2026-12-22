import type { RedactionRule } from './types';

// JWT: header starts with eyJ (base64url of {"...), payload similarly, then signature.
//
// The match starts at the beginning of the whole run of token characters, and the callback
// finds `eyJ` inside it. Letting the regex try every `eyJ` as a start is quadratic on input
// such as `eyJeyJeyJ…`.
const RE = /(?<![A-Za-z0-9_-])([A-Za-z0-9_-]+)\.eyJ[A-Za-z0-9_-]*\.[A-Za-z0-9_-]+/g;

export const jwtRule: RedactionRule = {
  apply(text) {
    let result = '';
    let done = 0;
    const re = new RegExp(RE);
    for (let m = re.exec(text); m !== null; m = re.exec(text)) {
      const run = m[1] as string;
      const header = run.indexOf('eyJ');
      if (header === -1) {
        // `foo.eyJ….eyJ….sig`: the next segment may be the header.
        re.lastIndex = m.index + run.length + 1;
        continue;
      }
      result += `${text.slice(done, m.index + header)}[REDACTED:jwt]`;
      done = re.lastIndex;
    }
    return { text: result + text.slice(done), triggered: done > 0 };
  },
  name: 'jwt',
};
