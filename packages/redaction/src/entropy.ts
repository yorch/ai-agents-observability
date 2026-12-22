/** Shannon entropy in bits per character. */
export function shannonEntropy(s: string): number {
  const freq = new Map<string, number>();
  for (const c of s) {
    freq.set(c, (freq.get(c) ?? 0) + 1);
  }
  let entropy = 0;
  for (const count of freq.values()) {
    const p = count / s.length;
    entropy -= p * Math.log2(p);
  }
  return entropy;
}

/**
 * Whether a base64-looking string reads as a file path: several segments, made of words.
 * Random characters switch between lower case, upper case and digits about every other
 * character; words rarely do. A capital that starts a word is not a switch.
 */
export function isFilePath(s: string): boolean {
  if (s.includes('+') || s.endsWith('=') || s.split('/').length < 3) {
    return false;
  }
  const switches = s.match(/[a-z](?=[A-Z0-9])|[A-Z](?=[0-9])|[0-9](?=[A-Za-z])/g)?.length ?? 0;
  return switches <= s.length / 6;
}
