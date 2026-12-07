import { describe, expect, it } from 'vitest';

import { resolveClientIp } from '../src/client-ip';

const h = (xff?: string, extra: Record<string, string> = {}) => {
  const headers = new Headers(extra);
  if (xff !== undefined) {
    headers.set('x-forwarded-for', xff);
  }
  return headers;
};

describe('resolveClientIp', () => {
  it('Nth from the right (XFF `6.6.6.6, 1.2.3.4`, count 1 -> 1.2.3.4)', () => {
    expect(resolveClientIp(h('6.6.6.6, 1.2.3.4'), 1)).toBe('1.2.3.4');
    expect(resolveClientIp(h('6.6.6.6, 1.1.1.1, 1.2.3.4, 10.0.0.1'), 2)).toBe('1.2.3.4');
  });
  it('uses the peer when count is 0 and never reads X-Real-IP', () => {
    expect(resolveClientIp(h('1.2.3.4', { 'x-real-ip': '9.9.9.9' }), 0, '198.51.100.5')).toBe(
      '198.51.100.5',
    );
    expect(resolveClientIp(h(undefined, { 'x-real-ip': '9.9.9.9' }), 1)).toBeNull();
    expect(resolveClientIp(h('1.2.3.4'), 0)).toBeNull();
  });
  it('falls back to the peer when the header is short or the entry is not an IP', () => {
    expect(resolveClientIp(h('1.2.3.4'), 2, '198.51.100.5')).toBe('198.51.100.5');
    expect(resolveClientIp(h('a, <script>'), 1, '198.51.100.5')).toBe('198.51.100.5');
    expect(resolveClientIp(h('garbage'), 1)).toBeNull();
  });
  it('strips ports and brackets', () => {
    expect(resolveClientIp(h('1.2.3.4:80'), 1)).toBe('1.2.3.4');
    expect(resolveClientIp(h('[2001:db8::1]:443'), 1)).toBe('2001:db8::1');
  });
});
