import { describe, expect, it, vi } from 'vitest';

import {
  disallowedAddressReason,
  MAX_ALERT_TARGET_LENGTH,
  validateAlertTarget,
} from '../src/alert-target';

const publicResolve = async () => ['93.184.216.34'];

describe('disallowedAddressReason', () => {
  it.each([
    '0.0.0.0',
    '10.1.2.3',
    '100.64.0.1',
    '100.100.100.200',
    '127.0.0.1',
    '127.255.255.254',
    '169.254.169.254',
    '172.16.0.1',
    '172.31.255.255',
    '192.168.1.1',
    '192.0.2.1',
    '198.18.0.1',
    '224.0.0.1',
    '255.255.255.255',
    '::',
    '::1',
    '::ffff:127.0.0.1',
    '::ffff:7f00:1',
    '::ffff:a9fe:a9fe',
    '::ffff:10.0.0.1',
    '::127.0.0.1',
    '0:0:0:0:0:ffff:c0a8:0101',
    '64:ff9b::a9fe:a9fe',
    'fc00::1',
    'fd00:ec2::254',
    'fe80::1',
    'fe80::1%eth0',
    'fec0::1',
    'ff02::1',
    '2001:db8::1',
    '2001::1',
    '2002:7f00:1::1',
    '2002:a9fe:a9fe::',
    '[::1]',
    'garbage',
  ])('rejects %s', (ip) => {
    expect(disallowedAddressReason(ip)).not.toBeNull();
  });

  it.each([
    '8.8.8.8',
    '93.184.216.34',
    '172.15.0.1',
    '172.32.0.1',
    '100.63.255.255',
    '100.128.0.1',
    '::ffff:8.8.8.8',
    '2606:4700:4700::1111',
    '2a00:1450:4001::200e',
    '64:ff9b::808:808',
  ])('accepts %s', (ip) => {
    expect(disallowedAddressReason(ip)).toBeNull();
  });
});

describe('validateAlertTarget webhook', () => {
  const ok = (url: string, resolve: (h: string) => Promise<string[]> = publicResolve) =>
    validateAlertTarget('webhook', url, { resolve });

  it('accepts a public https URL and normalises it', async () => {
    const r = await ok('https://Hooks.Example.com/alert?x=1');
    expect(r).toMatchObject({ ok: true, value: 'https://hooks.example.com/alert?x=1' });
  });

  it('accepts explicit 443', async () => {
    expect((await ok('https://hooks.example.com:443/a')).ok).toBe(true);
  });

  it.each([
    ['http scheme', 'http://hooks.example.com/a'],
    ['ftp scheme', 'ftp://hooks.example.com/a'],
    ['javascript scheme', 'javascript:alert(1)'],
    ['file scheme', 'file:///etc/passwd'],
    ['userinfo', 'https://user:pw@hooks.example.com/a'],
    ['username only', 'https://user@hooks.example.com/a'],
    ['non-standard port', 'https://hooks.example.com:8443/a'],
    ['port 80 on https', 'https://hooks.example.com:80/a'],
    ['fragment', 'https://hooks.example.com/a#x'],
    ['backslash trick', 'https://hooks.example.com\\@127.0.0.1/a'],
    ['whitespace', 'https://hooks.example.com/a b'],
    ['newline', 'https://hooks.example.com/a\nHost: x'],
    ['empty', ''],
    ['not a url', 'hooks.example.com'],
  ])('rejects %s', async (_n, url) => {
    expect((await ok(url)).ok).toBe(false);
  });

  it.each([
    'https://127.0.0.1/a',
    'https://127.1/a',
    'https://2130706433/a',
    'https://0x7f000001/a',
    'https://0x7f.0.0.1/a',
    'https://0177.0.0.1/a',
    'https://017700000001/a',
    'https://169.254.169.254/latest/meta-data',
    'https://2852039166/a',
    'https://0xa9fea9fe/a',
    'https://10.0.0.5/a',
    'https://192.168.0.1/a',
    'https://172.16.0.1/a',
    'https://100.64.0.1/a',
    'https://0.0.0.0/a',
    'https://[::1]/a',
    'https://[::ffff:127.0.0.1]/a',
    'https://[::ffff:7f00:1]/a',
    'https://[::ffff:169.254.169.254]/a',
    'https://[fd00:ec2::254]/a',
    'https://[fe80::1]/a',
    'https://[::]/a',
  ])('rejects IP literal %s', async (url) => {
    const resolve = vi.fn(publicResolve);
    const r = await validateAlertTarget('webhook', url, { resolve });
    expect(r.ok).toBe(false);
    expect(resolve).not.toHaveBeenCalled();
  });

  it('rejects internal hostnames without resolving', async () => {
    const resolve = vi.fn(publicResolve);
    for (const h of ['localhost', 'a.localhost', 'db.internal', 'printer.local', 'localhost.']) {
      const r = await validateAlertTarget('webhook', `https://${h}/a`, { resolve });
      expect(r.ok).toBe(false);
    }
    expect(resolve).not.toHaveBeenCalled();
  });

  it('rejects a name resolving to any private address (DNS rebinding shape)', async () => {
    expect(
      (await ok('https://evil.example/a', async () => ['93.184.216.34', '169.254.169.254'])).ok,
    ).toBe(false);
    expect((await ok('https://evil.example/a', async () => ['::ffff:127.0.0.1'])).ok).toBe(false);
    expect((await ok('https://evil.example/a', async () => ['10.0.0.1'])).ok).toBe(false);
  });

  it('rejects when resolution fails or is empty', async () => {
    expect(
      (
        await ok('https://nx.example/a', async () => {
          throw new Error('ENOTFOUND');
        })
      ).ok,
    ).toBe(false);
    expect((await ok('https://nx.example/a', async () => [])).ok).toBe(false);
  });

  it('bounds length', async () => {
    const long = `https://hooks.example.com/${'a'.repeat(MAX_ALERT_TARGET_LENGTH)}`;
    expect((await ok(long)).ok).toBe(false);
  });

  it('dev override allows http, ports and loopback but never credentials', async () => {
    const dev = { allowInsecureDev: true, resolve: async () => ['127.0.0.1'] };
    expect((await validateAlertTarget('webhook', 'http://localhost:3000/hook', dev)).ok).toBe(true);
    expect((await validateAlertTarget('webhook', 'http://127.0.0.1:9000/h', dev)).ok).toBe(true);
    expect((await validateAlertTarget('webhook', 'http://u:p@localhost/h', dev)).ok).toBe(false);
    expect((await validateAlertTarget('webhook', 'ftp://localhost/h', dev)).ok).toBe(false);
  });
});

describe('validateAlertTarget slack_webhook', () => {
  const v = (url: string) => validateAlertTarget('slack_webhook', url, { resolve: publicResolve });

  it('accepts hooks.slack.com/services/...', async () => {
    expect((await v('https://hooks.slack.com/services/T000/B000/XXXX')).ok).toBe(true);
  });

  it.each([
    'https://hooks.slack.com/other/T000',
    'https://hooks.slack.com/services/',
    'https://hooks.slack.com.evil.example/services/T/B/X',
    'https://evil.example/services/T/B/X',
    'https://hooks.slack.com@evil.example/services/T/B/X',
    'http://hooks.slack.com/services/T/B/X',
    'https://hooks.slack.com:8443/services/T/B/X',
  ])('rejects %s', async (url) => {
    expect((await v(url)).ok).toBe(false);
  });
});

describe('validateAlertTarget email', () => {
  const v = (s: string) => validateAlertTarget('email', s);

  it('accepts a plain address', async () => {
    expect(await v('ops@example.com')).toMatchObject({ ok: true, value: 'ops@example.com' });
  });

  it.each([
    'not-an-email',
    'a@b',
    'a b@example.com',
    'a@example.com,b@example.com',
    'a@example.com\r\nBcc: x@example.com',
    'Name <a@example.com>',
    '.a@example.com',
    'a..b@example.com',
    `${'a'.repeat(250)}@example.com`,
    '',
  ])('rejects %j', async (s) => {
    expect((await v(s)).ok).toBe(false);
  });
});

it('rejects unknown target types', async () => {
  // @ts-expect-error deliberately invalid
  expect((await validateAlertTarget('sms', 'x')).ok).toBe(false);
});

describe('validateAlertTarget reason redaction (F5)', () => {
  it('does not echo the resolved address in the caller-visible reason', async () => {
    const r = await validateAlertTarget('webhook', 'https://hooks.example.com/a', {
      resolve: async () => ['10.9.8.7'],
    });
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.reason).not.toMatch(/10\.9\.8\.7/);
      expect(r.detail).toMatch(/10\.9\.8\.7/);
    }
  });
});
