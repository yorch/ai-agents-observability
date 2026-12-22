import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';

const css = readFileSync(join(import.meta.dirname, '../src/styles/globals.css'), 'utf8');

const tokens = (from: string) => {
  const start = css.indexOf(from);
  return [...css.slice(start, css.indexOf('}', start)).matchAll(/(--c-[\w-]+):\s*([^;]+);/g)].map(
    (m) => `${m[1]}: ${m[2]}`,
  );
};

it('prints with the light palette, whatever theme is on screen', () => {
  const print = tokens('@media print {\n  :root {');
  expect(print.length).toBeGreaterThan(20);
  expect(print).toEqual(tokens('\nhtml.light {'));
});
