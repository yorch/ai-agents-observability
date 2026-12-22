/**
 * A reader who may see totals only, keeps every number, and adds and subtracts them as they
 * like. `sessions[i]` is who session `i` belongs to; an answer is the sessions one number adds
 * up. Returns a group of one or two people that some combination of the answers is about and
 * nobody else, or null when there is none.
 *
 * Exact, not a search: such a combination cancels the sessions of everybody else, so it exists
 * when the answers have a higher rank than they have without the group's sessions.
 */
export function whoCanBeWorkedOut(sessions: string[], answers: Set<number>[]): string[] | null {
  const people = [...new Set(sessions)].sort();
  const groups = people.flatMap((a, i) => people.slice(i).map((b) => [...new Set([a, b])]));
  const all = rank(sessions, answers, []);
  return groups.find((group) => all > rank(sessions, answers, group)) ?? null;
}

const P = 1_000_003;
const inverse = (n: number) => {
  let [r, base, e] = [1, n % P, P - 2];
  for (; e > 0; e = Math.floor(e / 2)) {
    if (e % 2 === 1) {
      r = (r * base) % P;
    }
    base = (base * base) % P;
  }
  return r;
};

/** Modulo a large prime, so that nothing is lost to rounding. */
function rank(sessions: string[], answers: Set<number>[], without: string[]): number {
  const columns = sessions.flatMap((who, i) => (without.includes(who) ? [] : [i]));
  const rows: number[][] = answers.map((a) => columns.map((i) => (a.has(i) ? 1 : 0)));
  let found = 0;
  for (let c = 0; c < columns.length && found < rows.length; c++) {
    const at = rows.findIndex((row, i) => i >= found && row[c] !== 0);
    if (at < 0) {
      continue;
    }
    [rows[found], rows[at]] = [rows[at] as number[], rows[found] as number[]];
    const pivot = rows[found] as number[];
    const scale = inverse(pivot[c] as number);
    for (let i = found + 1; i < rows.length; i++) {
      const row = rows[i] as number[];
      const factor = ((row[c] as number) * scale) % P;
      if (factor !== 0) {
        for (let k = c; k < row.length; k++) {
          row[k] = ((row[k] as number) + (P - factor) * (pivot[k] as number)) % P;
        }
      }
    }
    found++;
  }
  return found;
}
