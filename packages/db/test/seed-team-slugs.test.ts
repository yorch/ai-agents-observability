import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

// `sync-teams` stores a team as `<org>/<slug>`. With flat slugs in the seed, a team page that
// could not handle the slash worked in every review and failed on every real install.
describe('seeded team slugs', () => {
  const seed = readFileSync(new URL('../src/seed.ts', import.meta.url), 'utf8');

  it('have the shape a synced team has', () => {
    const literals = [
      ...seed.matchAll(/(?:githubSlug|teamSlug|PLATFORM_TEAM_SLUG)(?::| =) ([`'"][^`'"]*[`'"])/g),
    ];
    expect(literals.length).toBeGreaterThan(3);
    for (const [, literal] of literals) {
      expect(literal).toMatch(/^`\$\{SEED_ORG\}\/[a-z-]+`$/);
    }
  });
});
