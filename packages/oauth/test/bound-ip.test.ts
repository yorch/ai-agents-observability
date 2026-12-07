import { describe, expect, it } from 'vitest';

import { boundIp } from '../src/db';

describe('boundIp', () => {
  it('keeps valid IPv4 and IPv6 addresses', () => {
    expect(boundIp('1.2.3.4')).toBe('1.2.3.4');
    expect(boundIp(' 2001:db8::1 ')).toBe('2001:db8::1');
    expect(boundIp('fe80::1%eth0')).toBe('fe80::1%eth0');
  });

  it('stores null for anything that is not an IP', () => {
    for (const v of [
      '',
      '   ',
      'attacker',
      '6.6.6.6, 1.2.3.4',
      'x'.repeat(64),
      '1.2.3',
      null,
      undefined,
    ]) {
      expect(boundIp(v)).toBeNull();
    }
  });
});
