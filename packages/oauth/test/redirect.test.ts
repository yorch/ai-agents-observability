import { describe, expect, it } from 'vitest';
import {
  buildRedirectUrl,
  classifyRedirect,
  matchRedirectUri,
  parseRedirectUri,
  redirectDisplayHost,
  validateRegisteredRedirectUris,
} from '../src/redirect';

describe('parseRedirectUri: accepted forms', () => {
  it.each([
    ['https://app.example.com/cb', 'https'],
    ['https://app.example.com/cb?x=1', 'https'],
    ['http://127.0.0.1:8123/callback', 'loopback'],
    ['http://127.0.0.1/callback', 'loopback'],
    ['http://[::1]:9000/cb', 'loopback'],
    ['http://localhost:3000/callback', 'loopback'],
    ['http://localhost/callback', 'loopback'],
    ['cursor://anysphere.cursor-mcp/oauth/callback', 'custom'],
    ['vscode://vscode.github-authentication/did-authenticate', 'custom'],
    ['com.example.app:/oauth2redirect', 'custom'],
    ['com.example.my-app://cb', 'custom'],
    ['vscode-insiders://vscode.github-authentication/cb', 'custom'],
  ])('%s -> %s', (uri, kind) => {
    const p = parseRedirectUri(uri);
    expect(p.ok && p.kind).toBe(kind);
  });
});

describe('parseRedirectUri: rejected forms', () => {
  it.each([
    ['http://foo.localhost:3000/cb', 'localhost subdomain'],
    ['http://localhost.:3000/cb', 'localhost with a trailing dot'],
    ['http://localhost.evil.example:3000/cb', 'localhost lookalike'],
    ['http://user@localhost:3000/cb', 'userinfo'],
    ['http://localhost:3000/cb#x', 'fragment'],
    ['https://localhost/cb', 'localhost'],
    ['https://foo.localhost/cb', 'localhost'],
    ['https://app.example.com/cb#frag', 'fragment'],
    ['https://app.example.com/cb#', 'fragment'],
    ['https://user:pw@app.example.com/cb', 'userinfo'],
    ['https://user@app.example.com/cb', 'userinfo'],
    ['cursor://user:pw@host/cb', 'userinfo'],
    ['https://*.example.com/cb', 'wildcard'],
    ['https://app.example.com/*', 'wildcard'],
    ['http://example.com/cb', 'http non-loopback'],
    ['http://192.168.0.1/cb', 'http non-loopback'],
    ['http://127.0.0.2/cb', 'http non-loopback'],
    ['javascript:alert(1)', 'js'],
    ['data:text/html,hi', 'data'],
    ['file:///etc/passwd', 'file'],
    ['ftp://example.com/x', 'ftp'],
    ['https://app.example.com/a b', 'space'],
    ['https://app.example.com/\u0000', 'nul'],
    ['https://app.example.com\\evil.com', 'backslash'],
    ['/relative/path', 'relative'],
    ['', 'empty'],
    ['cursor:', 'empty custom'],
    ['myapp://cb', 'dotless, not an editor scheme'],
    ['x://cb', 'dotless'],
    ['Com.Example.App://cb', 'uppercase scheme as written'],
    ['CURSOR://anysphere/cb', 'uppercase editor scheme as written'],
    ['JavaScript:alert(1)', 'mixed-case js'],
    ['JAVASCRIPT:alert(1)', 'upper js'],
    ['DATA:text/html,hi', 'upper data'],
    ['vbscript:msgbox(1)', 'vbscript'],
    ['blob:https://example.com/uuid', 'blob'],
    ['about:blank', 'about'],
    ['chrome://settings', 'chrome'],
    ['chrome-extension://abc/cb', 'chrome-extension'],
    ['ws://example.com/x', 'ws'],
    ['wss://example.com/x', 'wss'],
    ['mailto:a@example.com', 'mailto'],
    ['view-source:https://example.com', 'view-source'],
    ['intent://x#Intent;end', 'intent'],
    ['.com.example://cb', 'leading dot'],
    ['com..example://cb', 'empty label'],
    ['com.example.://cb', 'trailing dot'],
    ['1com.example://cb', 'leading digit'],
    ['-com.example://cb', 'leading hyphen'],
    ['com.exa_mple://cb', 'underscore'],
    ['com.example+app://cb', 'plus'],
    ['com.ex\u00e4mple.app://cb', 'non-ascii label'],
    ['com.\u0435xample.app://cb', 'cyrillic homoglyph'],
    ['\uff4aavascript:alert(1)', 'fullwidth j'],
    ['\u00a0javascript:alert(1)', 'leading nbsp'],
    ['java\tscript:alert(1)', 'tab inside scheme'],
    ['java\nscript:alert(1)', 'newline inside scheme'],
    ['\njavascript:alert(1)', 'leading newline'],
    [' https://app.example.com/cb', 'leading space'],
    ['https://app.example.com/cb ', 'trailing space'],
    ['https://app.example.com/\u2028cb', 'line separator'],
    ['https://app.example.com/\u200bcb', 'zero width space'],
    ['https://app.example.com/\u202ecb', 'bidi override'],
    ['https://app.example.com/\ufeffcb', 'bom'],
    [`${'a'.repeat(30)}.${'b'.repeat(40)}://cb`, 'overlong scheme'],
  ])('%s (%s)', (uri) => {
    expect(parseRedirectUri(uri).ok).toBe(false);
  });

  it('rejects non-strings and overlong input', () => {
    expect(parseRedirectUri(undefined).ok).toBe(false);
    expect(parseRedirectUri(42).ok).toBe(false);
    expect(parseRedirectUri(`https://a.example.com/${'a'.repeat(2100)}`).ok).toBe(false);
  });
});

describe('validateRegisteredRedirectUris', () => {
  it('requires 1 to 10 entries and dedupes', () => {
    expect(validateRegisteredRedirectUris([]).ok).toBe(false);
    expect(validateRegisteredRedirectUris('x').ok).toBe(false);
    const many = Array.from({ length: 11 }, (_, i) => `https://a${i}.example.com/cb`);
    expect(validateRegisteredRedirectUris(many).ok).toBe(false);
    const r = validateRegisteredRedirectUris([
      'https://a.example.com/cb',
      'https://a.example.com/cb',
    ]);
    expect(r).toEqual({ ok: true, uris: ['https://a.example.com/cb'] });
  });

  it('fails the whole list on one bad entry', () => {
    expect(
      validateRegisteredRedirectUris(['https://a.example.com/cb', 'https://localhost/x']).ok,
    ).toBe(false);
  });
});

describe('matchRedirectUri', () => {
  const registered = [
    'https://app.example.com/cb',
    'http://127.0.0.1:1111/callback',
    'http://[::1]/callback',
    'cursor://anysphere.cursor-mcp/oauth/callback',
  ];

  it('matches https exactly, with no prefix, suffix or case games on the path', () => {
    expect(matchRedirectUri(registered, 'https://app.example.com/cb')).toBe(registered[0]);
    expect(matchRedirectUri(registered, 'https://APP.example.com/cb')).toBe(registered[0]);
    expect(matchRedirectUri(registered, 'https://app.example.com/cb/')).toBeNull();
    expect(matchRedirectUri(registered, 'https://app.example.com/cb/extra')).toBeNull();
    expect(matchRedirectUri(registered, 'https://app.example.com/CB')).toBeNull();
    expect(matchRedirectUri(registered, 'https://app.example.com/cb?x=1')).toBeNull();
    expect(matchRedirectUri(registered, 'https://app.example.com.evil.com/cb')).toBeNull();
    expect(matchRedirectUri(registered, 'https://evilapp.example.com/cb')).toBeNull();
  });

  it('ignores the port for loopback IP literals but nothing else', () => {
    expect(matchRedirectUri(registered, 'http://127.0.0.1:54321/callback')).toBe(registered[1]);
    expect(matchRedirectUri(registered, 'http://127.0.0.1/callback')).toBe(registered[1]);
    expect(matchRedirectUri(registered, 'http://127.0.0.1:54321/other')).toBeNull();
    expect(matchRedirectUri(registered, 'http://127.0.0.1:54321/callback?x=1')).toBeNull();
    expect(matchRedirectUri(registered, 'http://[::1]:7777/callback')).toBe(registered[2]);
    // Hosts are not interchangeable.
    expect(matchRedirectUri(['http://127.0.0.1/cb'], 'http://[::1]:7/cb')).toBeNull();
    // https on the same host is not loopback http.
    expect(matchRedirectUri(registered, 'https://127.0.0.1:1111/callback')).toBeNull();
  });

  it('matches localhost only with a port, any port, the same path and the same name', () => {
    const named = ['http://localhost:3118/callback'];
    expect(matchRedirectUri(named, 'http://localhost:60000/callback')).toBe(named[0]);
    expect(matchRedirectUri(named, 'http://localhost:80/callback')).toBe(named[0]);
    expect(matchRedirectUri(['http://localhost/callback'], 'http://localhost:60000/callback')).toBe(
      'http://localhost/callback',
    );
    for (const no of [
      'http://localhost/callback',
      'http://localhost:60000/other',
      'http://localhost:60000/callback?x=1',
      'http://127.0.0.1:60000/callback',
      'http://[::1]:60000/callback',
      'https://localhost:60000/callback',
    ]) {
      expect(matchRedirectUri(named, no), no).toBeNull();
    }
    expect(
      matchRedirectUri(['http://127.0.0.1/callback'], 'http://localhost:1/callback'),
    ).toBeNull();
  });

  it('matches custom schemes exactly', () => {
    expect(matchRedirectUri(registered, 'cursor://anysphere.cursor-mcp/oauth/callback')).toBe(
      registered[3],
    );
    expect(matchRedirectUri(registered, 'cursor://anysphere.cursor-mcp/oauth/other')).toBeNull();
    expect(matchRedirectUri(registered, 'vscode://anysphere.cursor-mcp/oauth/callback')).toBeNull();
  });

  it('never matches an unacceptable presented URI', () => {
    expect(matchRedirectUri(registered, 'https://app.example.com/cb#x')).toBeNull();
    expect(matchRedirectUri(registered, 'http://localhost/callback')).toBeNull();
    expect(matchRedirectUri(registered, undefined)).toBeNull();
    expect(matchRedirectUri([], 'https://app.example.com/cb')).toBeNull();
  });
});

describe('helpers', () => {
  it('classifies and renders hosts', () => {
    expect(classifyRedirect('https://a.example.com/x')).toBe('https');
    expect(classifyRedirect('http://127.0.0.1:1/x')).toBe('loopback');
    expect(classifyRedirect('cursor://x/y')).toBe('custom');
    expect(classifyRedirect('http://evil.com/x')).toBeNull();
    expect(redirectDisplayHost('https://a.example.com:8443/x')).toBe('a.example.com:8443');
    expect(redirectDisplayHost('cursor://x/y')).toBe('cursor://x/y');
  });

  it.each([
    [
      'cursor://anysphere.cursor-retrieval/oauth/cb',
      'cursor://anysphere.cursor-retrieval/oauth/cb',
    ],
    ['cursor://callback', 'cursor://callback'],
    ['vscode:x/cb', 'vscode:x/cb'],
    ['vscode:anthropic.claude-code/cb', 'vscode:anthropic.claude-code/cb'],
    ['com.example.app:/oauth2/cb', 'com.example.app:/oauth2/cb'],
    ['com.example.app://auth/cb', 'com.example.app://auth/cb'],
  ])('shows a custom-scheme redirect verbatim: %s', (uri, shown) => {
    expect(redirectDisplayHost(uri)).toBe(shown);
  });

  it('builds response URLs, appending to an existing query', () => {
    const u = new URL(
      buildRedirectUrl('https://a.example.com/cb?keep=1', {
        code: 'abc',
        iss: 'https://mcp.example.com',
        state: undefined,
      }),
    );
    expect(u.searchParams.get('keep')).toBe('1');
    expect(u.searchParams.get('code')).toBe('abc');
    expect(u.searchParams.get('iss')).toBe('https://mcp.example.com');
    expect(u.searchParams.has('state')).toBe(false);
    expect(buildRedirectUrl('cursor://x/y', { code: 'c' })).toBe('cursor://x/y?code=c');
    expect(buildRedirectUrl('http://127.0.0.1:5000/cb', { code: 'c' })).toBe(
      'http://127.0.0.1:5000/cb?code=c',
    );
  });
});
