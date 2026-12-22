import { describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/config', () => ({ getConfig: () => ({ appBaseUrl: 'https://obs.example.com' }) }));

import { isSameOriginRequest } from '../src/lib/same-origin';

const check = (headers: Record<string, string>) => isSameOriginRequest(new Headers(headers));

describe('isSameOriginRequest', () => {
  it.each([
    [{ 'sec-fetch-site': 'same-origin' }],
    [{ host: '10.0.0.5:3000', origin: 'http://10.0.0.5:3000' }],
    [{ host: 'web:3000', origin: 'https://obs.example.com' }],
    [{ host: 'web:3000', origin: 'https://other.dev', 'x-forwarded-host': 'other.dev' }],
  ])('accepts %j', (headers) => {
    expect(check(headers)).toBe(true);
  });

  it.each([
    [{}],
    [{ 'sec-fetch-site': 'same-site' }],
    [{ 'sec-fetch-site': 'cross-site' }],
    [{ 'sec-fetch-site': 'none' }],
    [{ host: 'obs.example.com', origin: 'https://evil.example.com' }],
    [{ host: 'obs.example.com', origin: 'null' }],
    // Fetch metadata wins over a matching Origin.
    [{ host: 'a.dev', origin: 'https://a.dev', 'sec-fetch-site': 'cross-site' }],
  ])('refuses %j', (headers) => {
    expect(check(headers as Record<string, string>)).toBe(false);
  });
});
