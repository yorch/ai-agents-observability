import { describe, expect, it } from 'vitest';

import { MAX_PIN_ATTEMPTS, pinAlertTargets } from '../src/alert-pin';

describe('pinAlertTargets', () => {
  it('rewrites the host to the literal and keeps Host and serverName', () => {
    expect(pinAlertTargets('https://hooks.example.com/a?b=1', ['93.184.216.34'])).toEqual([
      {
        address: '93.184.216.34',
        hostHeader: 'hooks.example.com',
        serverName: 'hooks.example.com',
        url: 'https://93.184.216.34/a?b=1',
      },
    ]);
  });

  it('keeps a non-default port in the Host header (dev override)', () => {
    const [t] = pinAlertTargets('http://hooks.example.com:8080/a', ['127.0.0.1'], {
      allowInsecureDev: true,
    });
    expect(t).toMatchObject({
      hostHeader: 'hooks.example.com:8080',
      url: 'http://127.0.0.1:8080/a',
    });
    expect(t?.serverName).toBeUndefined();
  });

  it.each(['169.254.169.254', '127.0.0.1', '10.0.0.1', 'fe80::1', '::1', 'fd00::1'])(
    'returns nothing when any address is non-public (%s)',
    (bad) => {
      expect(pinAlertTargets('https://h.example.com/', ['93.184.216.34', bad])).toEqual([]);
    },
  );

  it('does not apply the private-address refusal under allowInsecureDev', () => {
    expect(
      pinAlertTargets('http://h.example.com/', ['127.0.0.1'], { allowInsecureDev: true }),
    ).toHaveLength(1);
  });

  it('leaves an IP-literal URL unchanged, and refuses a private literal', () => {
    expect(pinAlertTargets('https://93.184.216.34/a', [])[0]).toMatchObject({
      url: 'https://93.184.216.34/a',
    });
    expect(pinAlertTargets('https://127.0.0.1/a', [])).toEqual([]);
  });

  it('refuses (does not fall back to the hostname) when the URL cannot carry the address', () => {
    for (const bad of ['fe80::1%eth0', 'not an address', '']) {
      expect(pinAlertTargets('https://h.example.com/', [bad], { allowInsecureDev: true })).toEqual(
        [],
      );
    }
    expect(
      pinAlertTargets('https://h.example.com/', ['93.184.216.34', 'fe80::1%eth0'], {
        allowInsecureDev: true,
      }),
    ).toEqual([]);
  });

  it('classifies addresses beyond the attempt cap before capping', () => {
    const answer = [
      ...Array.from({ length: MAX_PIN_ATTEMPTS }, (_, i) => `93.184.216.${i + 1}`),
      '10.0.0.1',
    ];
    expect(pinAlertTargets('https://h.example.com/', answer)).toEqual([]);
  });

  it('caps the number of attempts', () => {
    const many = Array.from({ length: 10 }, (_, i) => `93.184.216.${i + 1}`);
    expect(pinAlertTargets('https://h.example.com/', many)).toHaveLength(MAX_PIN_ATTEMPTS);
  });
});
