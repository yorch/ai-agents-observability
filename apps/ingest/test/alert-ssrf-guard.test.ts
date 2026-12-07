import { describe, expect, it, vi } from 'vitest';

import { dispatchAlert } from '../src/lib/notify/channel';
import { sendEmail } from '../src/lib/notify/email';
import { guardedPost } from '../src/lib/notify/guard';
import type { AlertPayload } from '../src/lib/notify/payload';
import { sendSlack } from '../src/lib/notify/slack';
import { sendWebhook } from '../src/lib/notify/webhook';

const payload: AlertPayload = {
  description: 'd',
  firedAt: '2026-06-24T12:00:00.000Z',
  ruleName: 'r',
  severity: 'warn',
  url: 'https://obs.example/org/dashboard',
} as AlertPayload;

const publicResolve = async () => ['93.184.216.34'];
const okFetch = () =>
  vi.fn(async () => new Response('ok', { status: 200 })) as unknown as typeof fetch;

describe('send-time SSRF guard', () => {
  it('posts to a public https target with redirect:manual and a timeout signal', async () => {
    const fetchImpl = okFetch();
    await sendWebhook('https://hooks.example.com/a', payload, {
      fetchImpl,
      resolve: publicResolve,
    });
    const [url, init] = (fetchImpl as unknown as ReturnType<typeof vi.fn>).mock.calls[0] as [
      string,
      RequestInit,
    ];
    expect(url).toBe('https://93.184.216.34/a');
    expect(init.redirect).toBe('manual');
    expect(init.method).toBe('POST');
    expect(init.signal).toBeInstanceOf(AbortSignal);
  });

  it('pins the connect to the validated literal with Host + serverName (single lookup)', async () => {
    const fetchImpl = okFetch();
    const resolve = vi.fn(async () => ['93.184.216.34']);
    await sendWebhook('https://hooks.example.com/a?x=1', payload, { fetchImpl, resolve });
    expect(resolve).toHaveBeenCalledTimes(1);
    const [url, init] = (fetchImpl as unknown as ReturnType<typeof vi.fn>).mock.calls[0] as [
      string,
      RequestInit & { tls?: { serverName: string } },
    ];
    expect(url).toBe('https://93.184.216.34/a?x=1');
    expect((init.headers as Record<string, string>).host).toBe('hooks.example.com');
    expect(init.tls).toEqual({ serverName: 'hooks.example.com' });
  });

  it('brackets an IPv6 pin', async () => {
    const fetchImpl = okFetch();
    await sendWebhook('https://hooks.example.com/a', payload, {
      fetchImpl,
      resolve: async () => ['2606:4700::1111'],
    });
    const [url] = (fetchImpl as unknown as ReturnType<typeof vi.fn>).mock.calls[0] as [string];
    expect(url).toBe('https://[2606:4700::1111]/a');
  });

  it.each([
    ['ECONNREFUSED code', Object.assign(new Error('connect failed'), { code: 'ECONNREFUSED' })],
    ['EHOSTUNREACH message', new Error('connect EHOSTUNREACH 93.184.216.34:443')],
    [
      'TLS cert mismatch (nested cause)',
      new Error('fetch failed', {
        cause: Object.assign(new Error('x'), { code: 'ERR_TLS_CERT_ALTNAME_INVALID' }),
      }),
    ],
  ])(
    'falls back to the next validated address when the request provably never left (%s)',
    async (_n, failure) => {
      const fetchImpl = vi
        .fn()
        .mockRejectedValueOnce(failure)
        .mockResolvedValueOnce(new Response('ok')) as unknown as typeof fetch;
      await sendWebhook('https://hooks.example.com/a', payload, {
        fetchImpl,
        resolve: async () => ['93.184.216.34', '93.184.216.35'],
      });
      const calls = (fetchImpl as unknown as ReturnType<typeof vi.fn>).mock.calls as [string][];
      expect(calls.map((c) => c[0])).toEqual([
        'https://93.184.216.34/a',
        'https://93.184.216.35/a',
      ]);
    },
  );

  it.each([
    ['ECONNRESET', Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' })],
    ['socket closed', new Error('The socket connection was closed unexpectedly.')],
    ['EPIPE', Object.assign(new Error('write EPIPE'), { code: 'EPIPE' })],
    ['timeout', Object.assign(new Error('timed out'), { name: 'TimeoutError' })],
  ])(
    'never POSTs to a second address after a failure that may follow the body (%s)',
    async (_n, failure) => {
      const fetchImpl = vi.fn().mockRejectedValue(failure) as unknown as typeof fetch;
      await expect(
        sendWebhook('https://hooks.example.com/a', payload, {
          fetchImpl,
          resolve: async () => ['93.184.216.34', '93.184.216.35'],
        }),
      ).rejects.toBe(failure);
      expect(fetchImpl).toHaveBeenCalledTimes(1);
    },
  );

  it('refuses the whole delivery when the answer mixes public and private addresses', async () => {
    const fetchImpl = okFetch();
    await expect(
      sendWebhook('https://hooks.example.com/a', payload, {
        fetchImpl,
        resolve: async () => ['93.184.216.34', '10.0.0.5'],
      }),
    ).rejects.toThrow(/refusing to send/);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('refuses when the host now resolves to a metadata/private address (rebinding)', async () => {
    const fetchImpl = okFetch();
    await expect(
      sendWebhook('https://hooks.example.com/a', payload, {
        fetchImpl,
        resolve: async () => ['169.254.169.254'],
      }),
    ).rejects.toThrow(/refusing to send/);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('does not reveal the resolved internal address in the error (F5); detail goes to onRefused only', async () => {
    const fetchImpl = okFetch();
    const onRefused = vi.fn();
    const err = await sendWebhook('https://hooks.example.com/a', payload, {
      fetchImpl,
      onRefused,
      resolve: async () => ['10.1.2.3'],
    }).then(
      () => null,
      (e: Error) => e,
    );
    expect(err?.message).toMatch(/target not allowed/);
    expect(err?.message).not.toMatch(/10\.1\.2\.3|resolves/);
    expect(onRefused).toHaveBeenCalledWith(expect.stringContaining('10.1.2.3'));
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it.each([
    'http://hooks.example.com/a',
    'https://127.0.0.1/a',
    'https://[::ffff:7f00:1]/a',
    'https://2130706433/a',
    'https://u:p@hooks.example.com/a',
    'https://hooks.example.com:8443/a',
    'https://localhost/a',
  ])('refuses %s without calling fetch', async (url) => {
    const fetchImpl = okFetch();
    await expect(sendWebhook(url, payload, { fetchImpl, resolve: publicResolve })).rejects.toThrow(
      /refusing to send/,
    );
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('does not follow redirects: a 3xx is a failure', async () => {
    const fetchImpl = vi.fn(
      async () =>
        new Response(null, { headers: { location: 'http://169.254.169.254/' }, status: 302 }),
    ) as unknown as typeof fetch;
    await expect(
      sendWebhook('https://hooks.example.com/a', payload, { fetchImpl, resolve: publicResolve }),
    ).rejects.toThrow(/redirected/);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('surfaces non-2xx statuses', async () => {
    const fetchImpl = vi.fn(
      async () => new Response('no', { status: 500 }),
    ) as unknown as typeof fetch;
    await expect(
      sendWebhook('https://hooks.example.com/a', payload, { fetchImpl, resolve: publicResolve }),
    ).rejects.toThrow(/500/);
  });

  it('aborts a hung request after the timeout', async () => {
    const fetchImpl = vi.fn(
      (_u: unknown, init: RequestInit) =>
        new Promise((_res, rej) => {
          init.signal?.addEventListener('abort', () => rej(new Error('aborted')));
        }),
    ) as unknown as typeof fetch;
    await expect(
      guardedPost(
        'webhook',
        'webhook',
        'https://hooks.example.com/a',
        {},
        {
          fetchImpl,
          resolve: publicResolve,
          timeoutMs: 20,
        },
      ),
    ).rejects.toThrow(/aborted/);
  });

  it('pins slack to hooks.slack.com/services', async () => {
    const fetchImpl = okFetch();
    await sendSlack('https://hooks.slack.com/services/T/B/X', payload, {
      fetchImpl,
      resolve: publicResolve,
    });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    await expect(
      sendSlack('https://hooks.example.com/services/T/B/X', payload, {
        fetchImpl,
        resolve: publicResolve,
      }),
    ).rejects.toThrow(/refusing to send/);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('dev override permits a loopback http receiver', async () => {
    const fetchImpl = okFetch();
    await sendWebhook('http://127.0.0.1:9000/h', payload, {
      allowInsecureDev: true,
      fetchImpl,
      resolve: publicResolve,
    });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('email refuses a header-injection or multi-recipient stored address', async () => {
    const cfg = { from: 'a@b.example', host: 'smtp.invalid', port: 25, secure: false };
    await expect(sendEmail('a@example.com\r\nBcc: x@example.com', payload, cfg)).rejects.toThrow(
      /recipient not allowed/,
    );
    await expect(sendEmail('a@example.com,b@example.com', payload, cfg)).rejects.toThrow(
      /recipient not allowed/,
    );
  });

  it('dispatchAlert logs a failed delivery for a disallowed target and never throws', async () => {
    const create = vi.fn(async () => ({}));
    const fetchImpl = okFetch();
    await dispatchAlert(
      { alertDeliveryLog: { create } },
      [{ channelType: 'webhook', config: { url: 'https://169.254.169.254/x' }, enabled: true }],
      payload,
      { guard: { fetchImpl, resolve: publicResolve }, sleep: async () => {} },
    );
    expect(fetchImpl).not.toHaveBeenCalled();
    const arg = (
      create.mock.calls[0] as unknown as [{ data: { success: boolean; error: string } }]
    )[0];
    expect(arg.data.success).toBe(false);
    expect(arg.data.error).toMatch(/refusing to send/);
  });
});
