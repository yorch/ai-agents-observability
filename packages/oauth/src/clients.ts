// Dynamic client registration (RFC 7591), public clients only (DESIGN 1.3).

import { formatScopeString, parseScopeString } from '@ai-agents-observability/schemas';
import type { DbOrTx } from './db';
import { OAuthError } from './errors';
import { validateRegisteredRedirectUris } from './redirect';

const ALLOWED_GRANT_TYPES = ['authorization_code', 'refresh_token'] as const;
const MAX_NAME = 100;
const MAX_URL = 2048;
const MAX_META = 200;

export type ClientRegistration = {
  clientName: string;
  redirectUris: string[];
  grantTypes: string[];
  scope: string | null;
  clientUri: string | null;
  logoUri: string | null;
  softwareId: string | null;
  softwareVersion: string | null;
};

// biome-ignore lint/suspicious/noControlCharactersInRegex: stripping control characters is the point
const CONTROL_CHARS = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g;
// Format characters (bidi overrides/isolates, zero-width and joiners, BOM) can reorder
// or hide text; separators (\p{Z}) other than a plain space are collapsed below.
const FORMAT_CHARS = /[\p{Cf}]/gu;
const SPACE_RUNS = /[\p{Z}\s]+/gu;

/**
 * Strip control, bidi and zero-width characters, collapse whitespace and cap the
 * length. Applied at registration AND again wherever a stored name is displayed (rows
 * written before this rule existed). The result is still untrusted text.
 */
export function sanitizeClientName(raw: string): string {
  const cleaned = raw
    .replace(SPACE_RUNS, ' ')
    .replace(CONTROL_CHARS, '')
    .replace(FORMAT_CHARS, '')
    .trim();
  return [...cleaned].slice(0, MAX_NAME).join('');
}

function optionalString(
  body: Record<string, unknown>,
  key: string,
  max: number,
): string | null | undefined {
  const v = body[key];
  if (v === undefined || v === null) {
    return null;
  }
  if (typeof v !== 'string') {
    return undefined;
  }
  return v.replace(CONTROL_CHARS, '').trim().slice(0, max) || null;
}

function optionalHttpsUrl(body: Record<string, unknown>, key: string): string | null {
  const v = body[key];
  if (v === undefined || v === null || v === '') {
    return null;
  }
  if (typeof v !== 'string' || v.length > MAX_URL) {
    throw new OAuthError('invalid_client_metadata', `${key} must be an https URL`);
  }
  try {
    const u = new URL(v);
    if (u.protocol !== 'https:' || u.username || u.password || u.hash) {
      throw new Error('bad');
    }
    return u.href;
  } catch {
    throw new OAuthError('invalid_client_metadata', `${key} must be an https URL`);
  }
}

/**
 * Validate an RFC 7591 registration body. Pure; throws `OAuthError`
 * (`invalid_redirect_uri` / `invalid_client_metadata`).
 */
export function validateClientRegistration(body: unknown): ClientRegistration {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    throw new OAuthError('invalid_client_metadata', 'registration body must be a JSON object');
  }
  const b = body as Record<string, unknown>;

  const method = b.token_endpoint_auth_method ?? 'none';
  if (method !== 'none') {
    throw new OAuthError(
      'invalid_client_metadata',
      'only public clients are supported (token_endpoint_auth_method must be "none")',
    );
  }

  let grantTypes: string[] = ['authorization_code'];
  if (b.grant_types !== undefined) {
    if (!Array.isArray(b.grant_types) || b.grant_types.length === 0) {
      throw new OAuthError('invalid_client_metadata', 'grant_types must be a non-empty array');
    }
    for (const g of b.grant_types) {
      if (typeof g !== 'string' || !(ALLOWED_GRANT_TYPES as readonly string[]).includes(g)) {
        throw new OAuthError('invalid_client_metadata', `unsupported grant_type`);
      }
    }
    grantTypes = [...new Set(b.grant_types as string[])];
    if (!grantTypes.includes('authorization_code')) {
      throw new OAuthError(
        'invalid_client_metadata',
        'grant_types must include authorization_code',
      );
    }
  }

  if (b.response_types !== undefined) {
    if (
      !Array.isArray(b.response_types) ||
      b.response_types.length === 0 ||
      b.response_types.some((r) => r !== 'code')
    ) {
      throw new OAuthError('invalid_client_metadata', 'response_types must be ["code"]');
    }
  }

  const uris = validateRegisteredRedirectUris(b.redirect_uris);
  if (!uris.ok) {
    throw new OAuthError('invalid_redirect_uri', uris.reason);
  }

  let scope: string | null = null;
  if (b.scope !== undefined && b.scope !== null) {
    if (typeof b.scope !== 'string' || b.scope.length > 1024) {
      throw new OAuthError('invalid_client_metadata', 'scope must be a space-delimited string');
    }
    // Unknown scopes are dropped, never granted.
    const parsed = parseScopeString(b.scope);
    scope = parsed.length > 0 ? formatScopeString(parsed) : null;
  }

  const nameRaw = b.client_name;
  if (nameRaw !== undefined && typeof nameRaw !== 'string') {
    throw new OAuthError('invalid_client_metadata', 'client_name must be a string');
  }
  const clientName = sanitizeClientName(typeof nameRaw === 'string' ? nameRaw : '');

  const softwareId = optionalString(b, 'software_id', MAX_META);
  const softwareVersion = optionalString(b, 'software_version', MAX_META);
  if (softwareId === undefined || softwareVersion === undefined) {
    throw new OAuthError('invalid_client_metadata', 'software_id/software_version must be strings');
  }

  return {
    clientName: clientName || 'Unnamed application',
    clientUri: optionalHttpsUrl(b, 'client_uri'),
    grantTypes,
    logoUri: optionalHttpsUrl(b, 'logo_uri'),
    redirectUris: uris.uris,
    scope,
    softwareId,
    softwareVersion,
  };
}

export type RegisteredClient = {
  clientId: string;
  clientIdIssuedAt: number;
  registration: ClientRegistration;
};

/** Validate and persist a registration. Rate limiting is the HTTP layer's job. */
export async function registerClient(
  db: DbOrTx,
  body: unknown,
  opts: { ip?: string | undefined; now?: Date } = {},
): Promise<RegisteredClient> {
  const registration = validateClientRegistration(body);
  const now = opts.now ?? new Date();
  const row = await db.oAuthClient.create({
    data: {
      ...registration,
      createdAt: now,
      registrationIp: opts.ip ?? null,
    },
  });
  return {
    clientId: row.id,
    clientIdIssuedAt: Math.floor(now.getTime() / 1000),
    registration,
  };
}

/** The RFC 7591 section 3.2.1 response body for a fresh registration. */
export function registrationResponse(r: RegisteredClient): Record<string, unknown> {
  return {
    client_id: r.clientId,
    client_id_issued_at: r.clientIdIssuedAt,
    client_name: r.registration.clientName,
    grant_types: r.registration.grantTypes,
    redirect_uris: r.registration.redirectUris,
    response_types: ['code'],
    token_endpoint_auth_method: 'none',
    ...(r.registration.scope ? { scope: r.registration.scope } : {}),
    ...(r.registration.clientUri ? { client_uri: r.registration.clientUri } : {}),
    ...(r.registration.logoUri ? { logo_uri: r.registration.logoUri } : {}),
    ...(r.registration.softwareId ? { software_id: r.registration.softwareId } : {}),
    ...(r.registration.softwareVersion ? { software_version: r.registration.softwareVersion } : {}),
  };
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isUuid(value: unknown): value is string {
  return typeof value === 'string' && UUID_RE.test(value);
}

/**
 * Load an enabled client. A malformed id short-circuits before the database so a
 * non-uuid never reaches a uuid column. Returns null for unknown or disabled.
 */
export async function getEnabledClient(db: DbOrTx, clientId: unknown) {
  if (!isUuid(clientId)) {
    return null;
  }
  const client = await db.oAuthClient.findUnique({ where: { id: clientId } });
  if (!client || client.disabledAt) {
    return null;
  }
  return client;
}
