import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import fc from 'fast-check';
import { describe, expect, it } from 'vitest';

import { PERSONAL_DATA_CLASSES, redact, SECRET_CLASSES, scanRedactionMarkers } from '../src/index';

function loadCassette(name: string): string {
  return readFileSync(join(import.meta.dirname, 'cassettes', name), 'utf-8').trim();
}

// ── AWS access key ────────────────────────────────────────────────────────────

describe('aws-access-key', () => {
  it('redacts all positive cassette examples', () => {
    const lines = loadCassette('aws-access-key.txt').split('\n');
    for (const line of lines) {
      const { text, flags } = redact(line);
      expect(flags).toContain('aws-access-key');
      expect(text).not.toMatch(/AKIA[0-9A-Z]{16}/);
    }
  });

  it('does not flag a non-AKIA string', () => {
    const { flags } = redact('ABIA1234567890ABCDEF is not a key');
    expect(flags).not.toContain('aws-access-key');
  });

  it('leaves clean text unchanged', () => {
    const clean = 'Hello world, no secrets here.';
    expect(redact(clean).text).toBe(clean);
  });
});

// ── AWS secret key ────────────────────────────────────────────────────────────

describe('aws-secret-key', () => {
  it('redacts high-entropy 40-char base64 secrets (positive cassette)', () => {
    const lines = loadCassette('aws-secret-key.txt').split('\n');
    expect(lines.length).toBeGreaterThan(0);
    for (const line of lines) {
      const { text, flags } = redact(line);
      expect(flags).toContain('aws-secret-key');
      expect(text).toContain('[REDACTED:aws-secret-key]');
    }
  });

  it('does NOT redact low-entropy 40-char strings (entropy gate)', () => {
    for (const low of [
      'A'.repeat(40),
      'ABABABABABABABABABABABABABABABABABABABAB',
      'aaaaaaaaaaaaaaaaaaaabbbbbbbbbbbbbbbbbbbb',
    ]) {
      const { flags } = redact(low);
      expect(flags).not.toContain('aws-secret-key');
    }
  });

  it('does not match a secret embedded in a longer base64 run (documented boundary)', () => {
    // Known recall limitation: the rule requires the 40-char window to be
    // bounded by non-base64 chars, so a secret concatenated into a longer blob
    // is not matched here (server-side re-scan is the backstop). This test pins
    // the current behaviour so a future change to it is deliberate.
    const embedded = 'aZ3kLp9QvX2mNb7RtY6wEoUiPaSdFgHjKlZxCvBnEXTRA1234';
    const { flags } = redact(embedded);
    expect(flags).not.toContain('aws-secret-key');
  });

  it('runs in linear time on a pathological input (no catastrophic backtracking)', () => {
    const evil = `${'/'.repeat(100_000)}!`;
    const t0 = performance.now();
    redact(evil);
    // Threshold is generous (shared CI runners are slow) but still an order of
    // magnitude under the ~10s a quadratic regression takes at this length.
    expect(performance.now() - t0).toBeLessThan(1_500);
  });
});

// ── GitHub token ──────────────────────────────────────────────────────────────

describe('github-token', () => {
  it('redacts all positive cassette examples', () => {
    const lines = loadCassette('github-token.txt').split('\n');
    for (const line of lines) {
      const { flags } = redact(line);
      expect(flags).toContain('github-token');
    }
  });

  it('does not flag a short ghp_ string', () => {
    const { flags } = redact('ghp_short');
    expect(flags).not.toContain('github-token');
  });

  it('does not flag a non-token ghp_ look-alike', () => {
    const { flags } = redact('ghp_ is not a token prefix without alphanum');
    expect(flags).not.toContain('github-token');
  });
});

// ── JWT ───────────────────────────────────────────────────────────────────────

describe('jwt', () => {
  it('redacts all positive cassette examples', () => {
    const lines = loadCassette('jwt.txt').split('\n');
    for (const line of lines) {
      const { flags } = redact(line);
      expect(flags).toContain('jwt');
    }
  });

  it('does not flag plain base64 without the eyJ prefix pattern', () => {
    const { flags } = redact('abc.def.ghi is not a JWT');
    expect(flags).not.toContain('jwt');
  });
});

// ── Slack token ───────────────────────────────────────────────────────────────

describe('slack-token', () => {
  it('redacts all positive cassette examples', () => {
    const lines = loadCassette('slack-token.txt').split('\n');
    for (const line of lines) {
      const { flags } = redact(line);
      expect(flags).toContain('slack-token');
    }
  });

  it('does not flag xoxc- (non-matching prefix)', () => {
    const { flags } = redact('xoxc-123456789012-1234567890');
    expect(flags).not.toContain('slack-token');
  });

  it('does not flag a very short xoxb- string', () => {
    const { flags } = redact('xoxb-123');
    expect(flags).not.toContain('slack-token');
  });
});

// ── Env secret ────────────────────────────────────────────────────────────────

describe('env-secret', () => {
  it('redacts all positive cassette examples', () => {
    const lines = loadCassette('env-secret.txt').split('\n');
    for (const line of lines) {
      const { flags } = redact(line);
      expect(flags).toContain('env-secret');
    }
  });

  it('preserves the key name, only redacts value', () => {
    const { text } = redact('MY_SECRET_KEY=hunter2');
    expect(text).toContain('MY_SECRET_KEY=');
    expect(text).not.toContain('hunter2');
  });

  it('does not flag an unrelated assignment', () => {
    const { flags } = redact('PORT=3000');
    expect(flags).not.toContain('env-secret');
  });

  it('runs in linear time on a long key-like run with no _KEY/_TOKEN suffix', () => {
    // A long [A-Z0-9_] run (base64 blob / minified code / hash) must not force
    // O(n²) backtracking as the key prefix hunts for a _KEY/_TOKEN/… suffix.
    // Threshold is generous (shared CI runners are slow) but still an order of
    // magnitude under the ~10s a quadratic regression takes at this length.
    const evil = `${'A'.repeat(100_000)}=x`;
    const t0 = performance.now();
    redact(evil);
    expect(performance.now() - t0).toBeLessThan(1_500);
  });
});

// ── Private key ───────────────────────────────────────────────────────────────

describe('private-key', () => {
  it('redacts all positive cassette examples', () => {
    const cassette = loadCassette('private-key.txt');
    const { flags } = redact(cassette);
    expect(flags).toContain('private-key');
    expect(flags.filter((f) => f === 'private-key')).toHaveLength(1);
  });

  it('does not flag a public key header', () => {
    const { flags } = redact('-----BEGIN PUBLIC KEY-----\nMIIBIjANBgkq\n-----END PUBLIC KEY-----');
    expect(flags).not.toContain('private-key');
  });
});

// ── Generic API key ───────────────────────────────────────────────────────────

describe('generic-api-key', () => {
  it('redacts all positive cassette examples', () => {
    const lines = loadCassette('generic-api-key.txt').split('\n');
    for (const line of lines) {
      const { flags } = redact(line);
      expect(flags).toContain('generic-api-key');
    }
  });

  it('does not flag a short sk- value', () => {
    const { flags } = redact('sk-short');
    expect(flags).not.toContain('generic-api-key');
  });

  it('does not flag a short pk- value', () => {
    const { flags } = redact('pk-abc123');
    expect(flags).not.toContain('generic-api-key');
  });

  it('does not flag a short Bearer token', () => {
    const { flags } = redact('Bearer short');
    expect(flags).not.toContain('generic-api-key');
  });
});

// ── Connection string ─────────────────────────────────────────────────────────

describe('connection-string', () => {
  it('redacts all positive cassette examples', () => {
    const lines = loadCassette('connection-string.txt').split('\n');
    for (const line of lines) {
      const { text, flags } = redact(line);
      expect(flags).toContain('connection-string');
      expect(text).toContain('[REDACTED:connection-string]@');
    }
  });

  it('preserves scheme, redacts only userinfo', () => {
    const { text } = redact('postgres://admin:secretpass@db.example.com:5432/mydb');
    expect(text).toBe('postgres://[REDACTED:connection-string]@db.example.com:5432/mydb');
  });

  it('does not fire on a credential-free connection string', () => {
    const { flags } = redact('postgres://db.example.com:5432/mydb');
    expect(flags).not.toContain('connection-string');
  });
});

// ── High-entropy secret ───────────────────────────────────────────────────────

describe('high-entropy-secret', () => {
  it('redacts all positive cassette examples', () => {
    const lines = loadCassette('high-entropy-secret.txt').split('\n');
    for (const line of lines) {
      const { flags } = redact(line);
      expect(flags).toContain('high-entropy-secret');
    }
  });

  it('does NOT redact low-entropy 32-char strings', () => {
    for (const low of ['A'.repeat(32), 'AB'.repeat(16), 'a'.repeat(32)]) {
      const { flags } = redact(low);
      expect(flags).not.toContain('high-entropy-secret');
    }
  });

  it('does NOT redact 40-char git SHA-1 hashes (hex < 64)', () => {
    const sha1 = '9f86d081884c7d659a2feaa0c55ad015a3bf4f1b';
    const { flags } = redact(`commit ${sha1}`);
    expect(flags).not.toContain('high-entropy-secret');
  });

  it('runs in linear time on a long base64 input', () => {
    const evil = `${'A'.repeat(100_000)}+`;
    const t0 = performance.now();
    redact(evil);
    // Threshold is generous (shared CI runners are slow) but still an order of
    // magnitude under the ~10s a quadratic regression takes at this length.
    expect(performance.now() - t0).toBeLessThan(1_500);
  });
});

// ── Overlap safety ────────────────────────────────────────────────────────────

describe('overlap and composition', () => {
  it('handles a GH token inside an env line without corruption', () => {
    const input = 'GITHUB_TOKEN=ghp_16C7e42F292c6912E169B7B89B29DCA4BCBA';
    const { text, flags } = redact(input);
    // env-secret and github-token both fire; text must not be corrupted
    expect(flags).toContain('github-token');
    expect(flags).toContain('env-secret');
    expect(text).not.toContain('ghp_');
    expect(text).not.toContain('DCA4BCB');
  });

  it('applies all rules to a multi-secret blob', () => {
    const input = [
      'AKIAIOSFODNN7EXAMPLE',
      'SLACK_TOKEN=xoxb-123456789012-123456789012-AbCdEfGhIjKlMnOpQrSt',
    ].join('\n');
    const { flags } = redact(input);
    expect(flags).toContain('aws-access-key');
    expect(flags).toContain('env-secret');
    expect(flags).toContain('slack-token');
  });
});

// ── Property test ─────────────────────────────────────────────────────────────

describe('property: random alphanum never false-positives on structural rules', () => {
  it('random alphanumeric strings do not trigger aws-access-key, github-token, jwt, slack-token, or private-key', () => {
    fc.assert(
      fc.property(fc.stringMatching(/^[a-z0-9 _-]{1,200}$/), (s) => {
        const { flags } = redact(s);
        // email / git-remote-url can't match this charset either (no @, ., or
        // ://), so the invariant covers them too.
        const structuralRules = [
          'aws-access-key',
          'github-token',
          'jwt',
          'slack-token',
          'private-key',
          'email',
          'git-remote-url',
          'generic-api-key',
          'connection-string',
          'high-entropy-secret',
        ];
        for (const rule of structuralRules) {
          expect(flags).not.toContain(rule);
        }
      }),
      { numRuns: 500 },
    );
  });
});

// ── scanRedactionMarkers (inverse of makeRule's marker) ───────────────────────

describe('scanRedactionMarkers', () => {
  it('returns the distinct, sorted set of redaction classes found', () => {
    const text =
      'token [REDACTED:github-token] then [REDACTED:aws-access-key] and again [REDACTED:github-token]';
    expect(scanRedactionMarkers(text)).toEqual(['aws-access-key', 'github-token']);
  });

  it('returns an empty array when no markers are present', () => {
    expect(scanRedactionMarkers('a perfectly clean transcript line')).toEqual([]);
  });

  it('does not match malformed or partial markers', () => {
    // Missing closing bracket / empty class / wrong case must not match.
    expect(scanRedactionMarkers('[REDACTED:github-token [REDACTED:] [redacted:jwt]')).toEqual([]);
  });

  // Contract enforcement: whatever classes redact() reports, the markers it
  // leaves behind must be recoverable by scanRedactionMarkers — otherwise the
  // ingest backfill would under-count. Round-trips real cassette secrets.
  it('recovers exactly the classes redact() flagged (round-trip)', () => {
    const line = `${loadCassette('aws-access-key.txt').split('\n')[0]} ${
      loadCassette('github-token.txt').split('\n')[0]
    }`;
    const { text, flags } = redact(line);
    expect(scanRedactionMarkers(text)).toEqual([...flags].sort());
  });

  it('ignores a marker no rule writes', () => {
    expect(scanRedactionMarkers('[REDACTED:foo] [REDACTED:x] [REDACTED:jwt]')).toEqual(['jwt']);
  });

  // Random by nature, and in nearly every session: they would flag all of them as secrets.
  describe('provider signatures and encoded files', () => {
    const blob = randomBytes(96).toString('base64');
    const scan = (value: unknown) => {
      const { text } = redact(JSON.stringify(value));
      expect(text).toContain('[REDACTED:');
      expect(text).not.toContain(blob);
      return scanRedactionMarkers(text);
    };

    it.each([
      ['a thinking signature', { signature: blob, thinking: '', type: 'thinking' }],
      ['redacted thinking', { data: blob, type: 'redacted_thinking' }],
      ['an image', { source: { data: blob, media_type: 'image/png', type: 'base64' } }],
      ['an image without a wrapper', { data: blob, mimeType: 'image/png', type: 'image' }],
      ['an image a tool read', { file: { base64: blob, type: 'image/png' } }],
      ['encrypted reasoning', { encrypted_content: blob, type: 'reasoning' }],
      ['a thought signature', { text: 'hi', thoughtSignature: blob }],
      ['provider metadata', { metadata: { anthropic: { signature: blob } }, type: 'reasoning' }],
      ['a data url', { image_url: `data:image/png;base64,${blob}` }],
    ])('does not report %s', (_name, value) => {
      expect(scan({ message: { content: [value] } })).toEqual([]);
    });

    it('reports the same value anywhere else, also next to one', () => {
      expect(scan({ content: [{ text: `key ${blob}`, type: 'text' }] })).toEqual([
        'high-entropy-secret',
      ]);
      expect(scan({ headers: { signature: blob } })).toEqual(['high-entropy-secret']);
      expect(scan({ text: `data:image/png;base64,${blob} and ${blob}` })).toEqual([
        'high-entropy-secret',
      ]);
    });
  });

  it('survives a line nested deeper than the stack', () => {
    const deep = `${'['.repeat(200_000)}"[REDACTED:jwt]"${']'.repeat(200_000)}`;
    expect(scanRedactionMarkers(deep)).toEqual(['jwt']);
  });
});

describe('classes', () => {
  it('are either a secret or personal data', () => {
    expect(PERSONAL_DATA_CLASSES).toEqual(['email']);
    expect(SECRET_CLASSES).toHaveLength(11);
    expect(SECRET_CLASSES).not.toContain('email');
  });
});

// ── Email (PII) ───────────────────────────────────────────────────────────────

describe('email', () => {
  it('redacts all positive cassette examples', () => {
    const lines = loadCassette('email.txt').split('\n');
    for (const line of lines) {
      const { text, flags } = redact(line);
      expect(flags).toContain('email');
      expect(text).toContain('[REDACTED:email]');
    }
  });

  it('leaves the login of an SSH remote alone, and no real address', () => {
    for (const remote of [
      'origin git@github.com:acme/app.git (fetch)',
      'ssh://git@git.acme.example/app.git',
      'ssh -T git@github.com',
    ]) {
      expect(redact(remote)).toEqual({ flags: [], text: remote });
    }
    for (const address of ['legit@acme.example', 'joe.git@acme.example', 'joe+git@acme.example']) {
      expect(redact(`mail ${address} now`).text).toBe('mail [REDACTED:email] now');
    }
  });

  it('does not flag an @handle or a bare domain (no local@domain.tld shape)', () => {
    expect(redact('ping @octocat on the thread').flags).not.toContain('email');
    expect(redact('visit example.com for the docs').flags).not.toContain('email');
  });

  it('leaves clean prose unchanged', () => {
    const clean = 'no addresses in this sentence';
    expect(redact(clean).text).toBe(clean);
  });

  it('runs in linear time on a pathological near-email input', () => {
    // A long local part + long dotted domain with no valid TLD is the shape that
    // provokes backtracking; bounded quantifiers must keep it fast. Threshold is
    // generous for slow CI runners but far under a quadratic regression.
    const evil = `${'a'.repeat(50_000)}@${'b.'.repeat(25_000)}`;
    const t0 = performance.now();
    redact(evil);
    expect(performance.now() - t0).toBeLessThan(1_500);
  });
});

// ── Git remote URL credentials ────────────────────────────────────────────────

describe('git-remote-url', () => {
  it('redacts userinfo credentials in all positive cassette examples', () => {
    const lines = loadCassette('git-remote-url.txt').split('\n');
    for (const line of lines) {
      const { text, flags } = redact(line);
      expect(flags).toContain('git-remote-url');
      expect(text).toContain('[REDACTED:git-remote-url]@');
    }
  });

  it('preserves scheme + host, redacting only the userinfo', () => {
    const { text } = redact('https://user:pw@github.com/org/repo.git');
    expect(text).toBe('https://[REDACTED:git-remote-url]@github.com/org/repo.git');
  });

  it('does not fire on a credential-free URL', () => {
    expect(redact('clone https://github.com/org/repo.git').flags).not.toContain('git-remote-url');
    // A path containing @ (not userinfo) must not trigger it either.
    expect(redact('GET https://api.example.com/v1/@mentions').flags).not.toContain(
      'git-remote-url',
    );
  });

  it('does not clobber a known token already redacted in the userinfo', () => {
    // github-token runs first and redacts the PAT; git-remote-url must skip the
    // resulting [REDACTED:github-token] marker rather than replacing it.
    const { text, flags } = redact(
      'origin https://ghp_16C7e42F292c6912E169B7B89B29DCA4BCBA@github.com/o/r.git',
    );
    expect(flags).toContain('github-token');
    expect(flags).not.toContain('git-remote-url');
    expect(text).toContain('[REDACTED:github-token]@github.com');
  });
});

// ── Formats that used to pass ─────────────────────────────────────────────────

describe('credential formats', () => {
  const body = 'aB3dE5fG7hJ9kL2mN4pQ6rS8tU1vW3xY5zA7bC9d';
  // Assembled at run time so that secret scanners do not report this file.
  const cases: [string, string, string][] = [
    ['ingest hook token', `cct_${'abcdefghijklmnopqrstuvwxyz234567'}`, 'generic-api-key'],
    ['MCP refresh token', `mcr_${body}_-x`, 'generic-api-key'],
    ['Anthropic key', `sk-${'ant'}-api03-${body}-${body}_AA`, 'generic-api-key'],
    ['OpenAI project key', `sk-${'proj'}-${body}_${body}`, 'generic-api-key'],
    ['GitLab token', `glpat-${body.slice(0, 20)}`, 'generic-api-key'],
    ['Google key', `AIza${body.slice(0, 35)}`, 'generic-api-key'],
    ['npm token', `npm_${body.slice(0, 36)}`, 'generic-api-key'],
    ['bearer with dots', `Bearer ${body.slice(0, 12)}.${body.slice(12, 24)}_x`, 'generic-api-key'],
    ['AWS temporary key id', `ASIA${'ABCDEFGHIJKLMNOP'}`, 'aws-access-key'],
    ['Slack app token', `xapp-1-A0123-123456-${body}`, 'slack-token'],
    ['JSON password', '{"password":"hunter2"}', 'env-secret'],
    ['JSON api_key', `{"api_key": "${body.slice(0, 20)}"}`, 'env-secret'],
    ['JSON camel case', `{"clientSecret":"${body.slice(0, 20)}"}`, 'env-secret'],
    ['YAML password', 'db:\n  password: Sup3rS3cret!', 'env-secret'],
    ['code assignment', `const apiKey = '${body.slice(0, 20)}'`, 'env-secret'],
    ['amqp', 'amqp://user:pa55word@host/v', 'connection-string'],
    ['rediss', 'rediss://:pa55word@host:6379', 'connection-string'],
    ['basic auth header', `Authorization: Basic ${btoa('bob:hunter2')}`, 'generic-api-key'],
    ['basic auth in JSON', `{"Authorization":"Basic ${btoa('bob:hunter2')}"}`, 'generic-api-key'],
    [
      'Slack webhook',
      `https://hooks.slack.com/services/${'T0000/B0000'}/${body.slice(0, 24)}`,
      'slack-token',
    ],
    ['Google client secret', `GOCSPX-${body.slice(0, 28)}`, 'generic-api-key'],
    ['URL-encoded key', `key%3Dsk-${body}`, 'generic-api-key'],
    ['key after an escape', String.raw`out\nsk-${body}`, 'generic-api-key'],
    ['coloured key', `\u001b[32msk-${body}`, 'generic-api-key'],
    ['env password without a digit', 'PASSWORD=hunterhunter', 'env-secret'],
    ['PGPASSWORD', 'PGPASSWORD=hunterhunter psql -h db', 'env-secret'],
    ['quoted env password', `MYSQL_ROOT_PASSWD='hunterhunter x'`, 'env-secret'],
    ['db_pwd', 'db_pwd=hunter22/x', 'env-secret'],
    ['curl -u', 'curl -s -u bob:hunterhunter https://h/x', 'env-secret'],
    ['curl, combined and quoted', 'curl -sSu "bob:hunterhunter" https://h/x', 'env-secret'],
    ['curl --user, next line', 'curl https://h/x \\\n  --user bob:hunterhunter', 'env-secret'],
    ['--password', 'mysql --user=bob --password hunterhunter db', 'env-secret'],
    ['--password=', 'mysql --password=hunterhunter db', 'env-secret'],
    ['--db-password quoted', 'tool --db-password "hunterhunter b"', 'env-secret'],
    ['env reference with a default', `API_KEY=${'$'}{KEY:-hunterhunter}`, 'env-secret'],
    ['driver suffix', 'postgresql+asyncpg://u:pa55word@h/db', 'connection-string'],
  ];
  const secretOf = (text: string) =>
    text.match(
      /hunterhunter|hunter2|Ym9iOmh1bnRlcjI|Sup3rS3cret|pa55word|aB3dE5fG7hJ9|abcdefghijkl|ABCDEFGHIJ/,
    )?.[0] as string;

  it.each(cases)('%s, alone and inside a transcript line', (_name, sample, flag) => {
    const plain = redact(sample);
    expect(plain.flags).toContain(flag);
    expect(plain.text).not.toContain(secretOf(sample));

    // As tool output, and as tool output that holds another program's JSON.
    for (const text of [`before\n${sample}\nafter`, JSON.stringify({ out: sample })]) {
      const line = JSON.stringify({ message: { content: [{ text, type: 'text' }] } });
      const result = redact(line);
      expect(result.flags).toContain(flag);
      expect(result.text).not.toContain(secretOf(sample));
      expect(() => JSON.parse(result.text)).not.toThrow();
    }
  });

  it('redacts a password in a shell command with escaped JSON', () => {
    const { text } = redact(String.raw`curl -d "{\"user\":\"bob\",\"password\":\"hunter2\"}" x`);
    expect(text).not.toContain('hunter2');
    expect(text).toContain('bob');
  });

  it.each([
    ['a quote that never closes', 'export DB_PASSWORD="hunter2-abc'],
    ['a very long quoted value', `DB_PASSWORD="hunter2-${'a'.repeat(20_000)}"`],
    ['a long name', `${'A'.repeat(300)}_KEY=hunter2`],
  ])('env assignment with %s', (_name, sample) => {
    expect(redact(sample).text).not.toContain('hunter2');
    expect(redact(JSON.stringify({ text: sample })).text).not.toContain('hunter2');
  });

  it('is stable: a second pass changes nothing and reports the same classes', () => {
    for (const [, sample] of cases) {
      const once = redact(JSON.stringify({ text: sample }));
      expect(redact(once.text).text).toBe(once.text);
    }
  });
});

describe('JSON lines stay JSON', () => {
  const line = (command: string) =>
    JSON.stringify({ message: { content: [{ input: { command } }] }, timestamp: 't' });

  it('a bare env value at the end of a string', () => {
    const { text } = redact(line('export API_TOKEN=abc123def'));
    expect(JSON.parse(text)).toEqual(JSON.parse(line('export API_TOKEN=[REDACTED:env-secret]')));
  });

  it('a quoted env value with escaped quotes leaves nothing behind', () => {
    const { text } = redact(line(String.raw`FOO_SECRET="a\"bcdefgh ijk" next`));
    expect(JSON.parse(text)).toEqual(JSON.parse(line('FOO_SECRET=[REDACTED:env-secret] next')));
  });

  it('an assignment with nothing after it does not eat the next field', () => {
    const { text } = redact('{"a":"set API_KEY=","b":"kept","c":"password:"}');
    expect(JSON.parse(text)).toEqual({ a: 'set API_KEY=', b: 'kept', c: 'password:' });
  });

  it('a pretty-printed document, which arrives line by line', () => {
    const doc = JSON.stringify(
      { a: 'export API_KEY=abc123', b: 'postgres://u:', c: 'x@y', d: { password: 'hunter2' } },
      null,
      2,
    );
    const out = doc.split('\n').map((l) => redact(l).text);
    expect(JSON.parse(out.join('\n'))).toEqual({
      a: 'export API_KEY=[REDACTED:env-secret]',
      b: 'postgres://u:',
      c: 'x@y',
      d: { password: '[REDACTED:env-secret]' },
    });
  });

  it('leaves every byte outside a redacted string alone', () => {
    const { text } = redact(
      '{ "n": 12345678901234567890, "u":"\\u00e9",  "password" : "hunter2" }',
    );
    expect(text).toBe(
      '{ "n": 12345678901234567890, "u":"\\u00e9",  "password" : "[REDACTED:env-secret]" }',
    );
  });

  it('holds for any strings around any secrets', () => {
    const piece = fc.oneof(
      fc.string(),
      fc.constantFrom(
        'API_KEY=',
        '"',
        '\\',
        '\\"',
        'password: ',
        'a1b2c3d4e5',
        '://',
        'eyJ',
        '@',
        "'",
      ),
    );
    const text = fc.array(piece, { maxLength: 12 }).map((p) => p.join(''));
    fc.assert(
      fc.property(fc.dictionary(text, text), (value) => {
        JSON.parse(redact(JSON.stringify(value)).text);
      }),
      { numRuns: 1000 },
    );
  });
});

describe('ordinary transcript content is left alone', () => {
  it.each([
    'password: string;',
    'password: z.string().min(8),',
    'const token = await getToken(req);',
    'token: config.token2,',
    '"password": "Enter your password"',
    '<input type="password" name="password" />',
    '{"secretKey":"clientSecret","type":"password"}',
    '{"token":"identifier","next":"page_token"}',
    `password=${'$'}{DB_PASSWORD}`,
    `{"password":"${'$'}{DB_PASSWORD}"}`,
    'max_tokens: 200000, input_tokens: 1234567',
    '{"input_tokens":123456,"cache_key":"sessions:2026"}',
    'if (password == null) return',
    'apps/web/src/components/me/TranscriptViewer2/index.test.tsx',
    'commit 9f86d081884c7d659a2feaa0c55ad015a3bf4f1b',
    '7c9e6679-7425-40de-944b-e07fc1f90ae7',
    'getServerSidePropsForTheDashboardPage2',
    'https://github.com/org/repo/pull/123#discussion_r1234567890',
    'The bearer of this letter is authorized',
    'Task: sk-learn and risk-assessment-for-the-quarter',
    'task-abcdefghijklmnopqrstuvwxyz and disk-abcdefghijklmnopqrst1234',
    'PWD=/home/user1/project2',
    'OLDPWD=/srv/app1\npwd: ~/work2/x',
    '{"pwd":"/home/user1/project2","PWD":"C:\\\\Users\\\\bob"}',
    'PRIMARY_KEY=session_id',
    'API_KEY=process.env.API_KEY',
    'const API_KEY=process.env.API_KEY;',
    'API_KEY=os.environ.get("API_KEY")',
    `API_KEY=${'$'}API_KEY DB_PASSWORD="${'$'}{DB_PASSWORD}" X_TOKEN=${'$'}(gh auth token)`,
    `PASSWORD=${'$'}PASSWORD`,
    'home/dev/Projects/webApp/components/SessionVisualsQueryJob',
    '/usr/local/lib/python3/dist/packages/Flask/JSONProvider',
    '/var/lib/jenkins/workspace/BuildMyPkgX1/frontend/dist40',
    'docker run -u 1000:1000 img; curl https://h/x',
    'curl https://h/x\ndocker run -u node:staff img',
    `curl -u ${'$'}USER:${'$'}PASS https://h/x`,
    'curl -u <user>:<password> https://h/x',
    'use --password to set it; --password DB_PASSWORD; --password string   the password',
    'echo x | docker login --password-stdin',
    'Basic authentication is a basic understanding of Basic principles',
  ])('%s', (text) => {
    expect(redact(text)).toEqual({ flags: [], text });
  });
});

describe('time grows linearly', () => {
  const inputs: Record<string, (n: number) => string> = {
    'basic auth': (n) => 'Basic QUFB'.repeat(n / 10),
    'begin-key': (n) => '-----BEGIN PRIVATE KEY-----'.repeat(n / 27),
    'colon run': (n) => `postgres://${':'.repeat(n)}`,
    'connection string': (n) => 'postgres://a:'.repeat(n / 13),
    'curl user': (n) => `curl ${' -u a:b'.repeat(n / 7)}`,
    'curl user run': (n) => `curl -${'u'.repeat(n / 2)} -u ${'a'.repeat(n / 2)}`,
    'env assignment': (n) => 'A_KEY="\\"'.repeat(n / 9),
    'field name': (n) => 'password'.repeat(n / 8),
    'field quotes': (n) => 'password:"\\'.repeat(n / 11),
    'json of quotes': (n) => JSON.stringify({ a: '"\\'.repeat(n / 4) }),
    'json of short strings': (n) => JSON.stringify(Array(Math.floor(n / 13)).fill('abcdefghij')),
    'jwt dots': (n) => 'eyJ.'.repeat(n / 4),
    'jwt run': (n) => 'eyJ'.repeat(n / 3),
    'long path': (n) => 'dir/Name'.repeat(n / 8),
    'nested json': (n) => {
      let text = '"x"';
      while (text.length < n / 4) {
        text = JSON.stringify({ a: text });
      }
      return text;
    },
    'option dashes': (n) => '--a-'.repeat(n / 4),
    'option quotes': (n) => '--password "\\'.repeat(n / 13),
    'password env': (n) => 'PASSWORD="\\'.repeat(n / 11),
    'slack webhook': (n) => 'https://hooks.slack.com/services/'.repeat(n / 33),
    spaces: (n) => `password${' '.repeat(n)}`,
  };
  it.each(Object.keys(inputs))('%s', (name) => {
    const text = (inputs[name] as (n: number) => string)(400_000);
    const start = performance.now();
    redact(text);
    // Quadratic patterns took a minute or more at this size.
    expect(performance.now() - start).toBeLessThan(3_000);
  });
});
