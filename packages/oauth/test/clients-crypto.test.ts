import { describe, expect, it } from 'vitest';
import {
  getEnabledClient,
  registerClient,
  registrationResponse,
  sanitizeClientName,
  validateClientRegistration,
} from '../src/clients';
import { isValidPkceString, verifyPkceS256 } from '../src/codes';
import { constantTimeEqual, constantTimeEqualOpt, randomToken, sha256Hex } from '../src/crypto';
import { OAuthError } from '../src/errors';
import { FakeDb } from './fake-db';
import { challengeFor, VERIFIER } from './helpers';

const valid = { client_name: 'My Agent', redirect_uris: ['https://app.example.com/cb'] };

function code(fn: () => unknown): string | undefined {
  try {
    fn();
  } catch (e) {
    return e instanceof OAuthError ? e.code : 'other';
  }
  return undefined;
}

describe('crypto', () => {
  it('random tokens are 43 chars of base64url for 32 bytes and never repeat', () => {
    const a = randomToken(32);
    expect(a).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(randomToken(32)).not.toBe(a);
  });

  it('sha256Hex matches the known vector', async () => {
    expect(await sha256Hex('abc')).toBe(
      'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
    );
  });

  it('constantTimeEqual compares content and length', () => {
    expect(constantTimeEqual('abc', 'abc')).toBe(true);
    expect(constantTimeEqual('abc', 'abd')).toBe(false);
    expect(constantTimeEqual('abc', 'abcd')).toBe(false);
    expect(constantTimeEqual('', '')).toBe(true);
    expect(constantTimeEqual('\u00e9', '\u00e9')).toBe(true);
    expect(constantTimeEqualOpt(null, 'x')).toBe(false);
    expect(constantTimeEqualOpt(undefined, 'x')).toBe(false);
    expect(constantTimeEqualOpt('x', 'x')).toBe(true);
  });
});

describe('PKCE', () => {
  it('accepts the RFC 7636 appendix B vector and rejects plain / wrong verifier', async () => {
    const v = 'dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk';
    expect(await verifyPkceS256(v, 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM')).toBe(true);
    expect(await verifyPkceS256(v, v)).toBe(false);
    expect(await verifyPkceS256(`${v}x`, 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM')).toBe(
      false,
    );
    expect(await verifyPkceS256(VERIFIER, await challengeFor())).toBe(true);
  });

  it('enforces the 43-128 character alphabet', () => {
    expect(isValidPkceString('a'.repeat(42))).toBe(false);
    expect(isValidPkceString('a'.repeat(43))).toBe(true);
    expect(isValidPkceString('a'.repeat(128))).toBe(true);
    expect(isValidPkceString('a'.repeat(129))).toBe(false);
    expect(isValidPkceString(`${'a'.repeat(42)}+`)).toBe(false);
    expect(isValidPkceString(`${'a'.repeat(42)}=`)).toBe(false);
    expect(isValidPkceString(undefined)).toBe(false);
  });
});

describe('validateClientRegistration', () => {
  it('accepts a minimal public client and defaults grant types', () => {
    const r = validateClientRegistration(valid);
    expect(r.grantTypes).toEqual(['authorization_code']);
    expect(r.clientName).toBe('My Agent');
    expect(r.scope).toBeNull();
  });

  it('rejects confidential clients, other grants and response types', () => {
    expect(
      code(() =>
        validateClientRegistration({ ...valid, token_endpoint_auth_method: 'client_secret_basic' }),
      ),
    ).toBe('invalid_client_metadata');
    expect(code(() => validateClientRegistration({ ...valid, grant_types: ['password'] }))).toBe(
      'invalid_client_metadata',
    );
    expect(
      code(() => validateClientRegistration({ ...valid, grant_types: ['refresh_token'] })),
    ).toBe('invalid_client_metadata');
    expect(code(() => validateClientRegistration({ ...valid, response_types: ['token'] }))).toBe(
      'invalid_client_metadata',
    );
    expect(code(() => validateClientRegistration('x'))).toBe('invalid_client_metadata');
    expect(code(() => validateClientRegistration(null))).toBe('invalid_client_metadata');
  });

  it('reports bad redirect URIs as invalid_redirect_uri', () => {
    for (const bad of [
      [],
      ['https://localhost/cb'],
      ['https://x.example.com/cb#f'],
      ['javascript:1'],
      undefined,
    ]) {
      expect(code(() => validateClientRegistration({ ...valid, redirect_uris: bad }))).toBe(
        'invalid_redirect_uri',
      );
    }
  });

  it('strips control characters and truncates the name; defaults when empty', () => {
    const r = validateClientRegistration({ ...valid, client_name: `A\u0000B\n${'x'.repeat(200)}` });
    expect(r.clientName.startsWith('AB')).toBe(true);
    expect(r.clientName.length).toBe(100);
    expect(validateClientRegistration({ ...valid, client_name: '\u0007' }).clientName).toBe(
      'Unnamed application',
    );
    expect(code(() => validateClientRegistration({ ...valid, client_name: 5 }))).toBe(
      'invalid_client_metadata',
    );
  });

  it('strips bidi, zero-width and format characters and collapses whitespace in names', () => {
    expect(sanitizeClientName('Cl\u202Eaude\u200B  \u00A0Code\u2066')).toBe('Claude Code');
    expect(sanitizeClientName('a\t\n b')).toBe('a b');
  });

  it('drops unknown scopes and orders the rest', () => {
    expect(validateClientRegistration({ ...valid, scope: 'me:write bogus me:read' }).scope).toBe(
      'me:read me:write',
    );
    expect(validateClientRegistration({ ...valid, scope: 'bogus' }).scope).toBeNull();
  });

  it('requires https for client_uri/logo_uri', () => {
    expect(
      validateClientRegistration({ ...valid, client_uri: 'https://a.example.com/' }).clientUri,
    ).toBe('https://a.example.com/');
    expect(
      code(() => validateClientRegistration({ ...valid, logo_uri: 'http://a.example.com/l.png' })),
    ).toBe('invalid_client_metadata');
    expect(code(() => validateClientRegistration({ ...valid, client_uri: 'javascript:1' }))).toBe(
      'invalid_client_metadata',
    );
  });
});

describe('registerClient / getEnabledClient', () => {
  it('persists, returns an RFC 7591 body, and never confers a secret', async () => {
    const db = new FakeDb();
    const reg = await registerClient(
      db.asDb(),
      { ...valid, scope: 'me:read' },
      { ip: '203.0.113.7' },
    );
    const body = registrationResponse(reg);
    expect(body.client_id).toBe(reg.clientId);
    expect(body.token_endpoint_auth_method).toBe('none');
    expect(body).not.toHaveProperty('client_secret');
    expect(db.rows('oAuthClient')[0]?.registrationIp).toBe('203.0.113.7');
    expect(await getEnabledClient(db.asDb(), reg.clientId)).not.toBeNull();
  });

  it('treats disabled, unknown and malformed ids as absent', async () => {
    const db = new FakeDb();
    const reg = await registerClient(db.asDb(), valid);
    db.one('oAuthClient').disabledAt = new Date();
    expect(await getEnabledClient(db.asDb(), reg.clientId)).toBeNull();
    expect(await getEnabledClient(db.asDb(), '00000000-0000-4000-8000-000000000000')).toBeNull();
    expect(await getEnabledClient(db.asDb(), 'not-a-uuid')).toBeNull();
    expect(await getEnabledClient(db.asDb(), undefined)).toBeNull();
  });
});
