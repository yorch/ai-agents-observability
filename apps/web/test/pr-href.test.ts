import { describe, expect, it } from 'vitest';

import { prHref } from '../src/lib/pr-href';

const pr = { prNumber: 12, repoName: 'api', repoOwner: 'acme' };

describe('prHref', () => {
  it('links to the configured GitHub host', () => {
    expect(prHref(pr, 'https://github.com')).toBe('https://github.com/acme/api/pull/12');
    expect(prHref(pr, 'https://ghe.example.com/')).toBe('https://ghe.example.com/acme/api/pull/12');
  });
});
