import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

// WCAG AA for the small text (10-12px) the app sets: 4.5:1 for every ink token on
// every surface it can sit on, computed from the tokens themselves.
const css = readFileSync(join(import.meta.dirname, '../src/styles/globals.css'), 'utf8');

type Rgb = [number, number, number];

function tokens(selector: string): Map<string, string> {
  const start = css.indexOf(`\n${selector} {`);
  const block = css.slice(start, css.indexOf('\n}', start));
  return new Map(
    [...block.matchAll(/--c-([\w-]+):\s*([^;]+);/g)].map((m) => [m[1] ?? '', (m[2] ?? '').trim()]),
  );
}

function hex(value: string | undefined): Rgb {
  const m = /^#(..)(..)(..)$/.exec(value ?? '');
  if (!m) {
    throw new Error(`not a hex colour: ${value}`);
  }
  return [m[1], m[2], m[3]].map((p) => Number.parseInt(p ?? '', 16)) as Rgb;
}

/** An `rgba()` token composited over an opaque ground. */
function over(value: string | undefined, ground: Rgb): Rgb {
  const parts = /^rgba\(([^)]+)\)$/
    .exec(value ?? '')?.[1]
    ?.split(',')
    .map(Number);
  if (parts?.length !== 4) {
    throw new Error(`not an rgba colour: ${value}`);
  }
  const alpha = parts[3] ?? 1;
  return ground.map((g, i) => (parts[i] ?? 0) * alpha + g * (1 - alpha)) as Rgb;
}

function luminance(rgb: Rgb): number {
  const [r, g, b] = rgb.map((v) => {
    const c = v / 255;
    return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  }) as Rgb;
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function contrast(a: Rgb, b: Rgb): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x) as [number, number];
  return (hi + 0.05) / (lo + 0.05);
}

describe.each([
  ['dark', ':root'],
  ['light', 'html.light'],
])('%s theme contrast', (_theme, selector) => {
  const t = tokens(selector);

  it.each(['text', 'text-2', 'text-3'])('%s is readable on every surface', (ink) => {
    for (const surface of ['bg', 'surface', 'surface-2', 'surface-3']) {
      const ratio = contrast(hex(t.get(ink)), hex(t.get(surface)));
      expect(ratio, `${ink} on ${surface}`).toBeGreaterThanOrEqual(4.5);
    }
  });

  it.each(['accent', 'good', 'warn', 'crit', 'merged'])('%s is readable on its chip', (tone) => {
    for (const surface of ['bg', 'surface', 'surface-2']) {
      const chip = over(t.get(`${tone}-soft`), hex(t.get(surface)));
      expect(contrast(hex(t.get(tone)), chip), `${tone} chip on ${surface}`).toBeGreaterThanOrEqual(
        4.5,
      );
      expect(contrast(hex(t.get(tone)), hex(t.get(surface)))).toBeGreaterThanOrEqual(4.5);
    }
  });
});
