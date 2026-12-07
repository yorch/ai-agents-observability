import { describe, expect, it } from 'vitest';

import { clientIp, trustedClientIp } from '../src/lib/request-meta';

const h = (xff?: string, realIp?: string) => {
  const headers = new Headers();
  if (xff !== undefined) {
    headers.set('x-forwarded-for', xff);
  }
  if (realIp !== undefined) {
    headers.set('x-real-ip', realIp);
  }
  return headers;
};

describe('web clientIp / trustedClientIp', () => {
  it('takes the Nth entry from the right (review example: one appending proxy)', () => {
    expect(trustedClientIp(h('6.6.6.6, 1.2.3.4'), 1)).toBe('1.2.3.4');
    expect(clientIp(h('6.6.6.6, 1.2.3.4'), 1)).toBe('1.2.3.4');
    expect(trustedClientIp(h('6.6.6.6, 1.1.1.1, 1.2.3.4, 10.0.0.1'), 2)).toBe('1.2.3.4');
  });

  it('never falls back to X-Real-IP when a count is set', () => {
    expect(trustedClientIp(h(undefined, '6.6.6.6'), 1)).toBeNull();
    expect(clientIp(h('garbage', '6.6.6.6'), 1)).toBeNull();
    expect(clientIp(h('1.2.3.4', '6.6.6.6'), 2)).toBeNull();
  });

  it('trustedClientIp ignores both headers with a zero count; clientIp keeps the X-Real-IP legacy fallback', () => {
    expect(trustedClientIp(h('6.6.6.6', '7.7.7.7'), 0)).toBeNull();
    expect(clientIp(h('6.6.6.6', '7.7.7.7'), 0)).toBe('7.7.7.7');
    expect(clientIp(h(undefined, 'not-an-ip'), 0)).toBeNull();
  });

  it('strips ports and rejects non-IPs', () => {
    expect(trustedClientIp(h('1.2.3.4:5555'), 1)).toBe('1.2.3.4');
    expect(trustedClientIp(h('[2001:db8::1]:443'), 1)).toBe('2001:db8::1');
    expect(trustedClientIp(h('<script>'), 1)).toBeNull();
  });
});
