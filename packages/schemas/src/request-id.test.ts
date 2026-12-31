import { describe, expect, it } from 'vitest';

import { acceptRequestId } from './request-id';

describe('acceptRequestId', () => {
  it('keeps a proxy-shaped id', () => {
    expect(acceptRequestId('01939f6c-1234-7000-8000-000000000001')).toBe(
      '01939f6c-1234-7000-8000-000000000001',
    );
    expect(acceptRequestId('Root=1'.replace('=', ':'))).toBe('Root:1');
  });

  it.each([
    ['nothing', null],
    ['an empty header', ''],
    ['a line break', 'abc\ninjected log line'],
    ['a kilobyte of text', 'x'.repeat(1_024)],
    ['markup', '<script>'],
  ])('replaces %s with a fresh id', (_name, supplied) => {
    const id = acceptRequestId(supplied);
    expect(id).not.toBe(supplied);
    expect(id).toMatch(/^[0-9a-f-]{36}$/);
  });
});
