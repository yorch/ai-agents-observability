import {
  approveAuthorizationRequest,
  denyAuthorizationRequest,
  getPendingRequest,
  OAuthError,
} from '@ai-agents-observability/oauth';

import { currentUser } from '@/lib/auth';
import { getConfig } from '@/lib/config';
import {
  type ConsentErrorCode,
  consentPath,
  isRequestId,
  isSameOriginPost,
  loadGrantableScopes,
  redirectMatchesRegistered,
  selectScopes,
  withOAuthHeaders,
} from '@/lib/oauth-consent';
import { publicAppOrigin } from '@/lib/oauth-origin';
import { getPrisma } from '@/lib/prisma';

export const dynamic = 'force-dynamic';

function see(location: string): Response {
  return withOAuthHeaders(new Response(null, { headers: { Location: location }, status: 303 }));
}

function text(status: number, body: string): Response {
  return withOAuthHeaders(new Response(body, { status }));
}

function field(form: FormData, key: string): string {
  const v = form.get(key);
  return typeof v === 'string' ? v : '';
}

function leave(
  redirectUrl: string,
  registered: string,
  back: (c?: ConsentErrorCode) => Response,
): Response {
  if (!redirectMatchesRegistered(redirectUrl, registered)) {
    return back('invalid_request');
  }
  return see(redirectUrl);
}

/**
 * Approve or deny an authorization request. A plain route handler (not a server
 * action) because it must answer a real 303 to the client's redirect_uri, which may
 * be `cursor://` or `http://127.0.0.1:port`. That loses the server action's built-in
 * origin check, so it is done here: Origin must equal the app origin, the request's
 * single-use consent nonce must match, and the session is re-read.
 */
export async function POST(req: Request): Promise<Response> {
  const config = getConfig();
  if (!config.mcpPublicUrl) {
    return text(404, 'Not found');
  }
  const expected = publicAppOrigin({
    appBaseUrl: config.appBaseUrl,
    isProduction: config.isProduction,
    requestUrl: req.url,
  });
  if (!isSameOriginPost(req.headers, expected)) {
    return text(403, 'Cross-origin request refused');
  }

  let form: FormData;
  try {
    form = await req.formData();
  } catch {
    return text(400, 'Bad request');
  }
  const requestId = field(form, 'request');
  if (!isRequestId(requestId)) {
    return text(400, 'Bad request');
  }
  const back = (code?: ConsentErrorCode): Response => see(consentPath(requestId, code) as string);

  const user = await currentUser();
  if (!user) {
    // Back through login; the consent page rebuilds the form with the nonce.
    const next = consentPath(requestId) as string;
    return see(`/login?next=${encodeURIComponent(next)}`);
  }

  const decision = field(form, 'decision');
  const nonce = field(form, 'consent_nonce');
  const db = getPrisma();
  const pending = await getPendingRequest(db, requestId);
  if (!pending || nonce === '') {
    return back('invalid_request');
  }
  const issuer = config.mcpPublicUrl;

  try {
    if (decision === 'deny') {
      const out = await denyAuthorizationRequest(db, { consentNonce: nonce, issuer, requestId });
      return leave(out.redirectUrl, pending.redirectUri, back);
    }
    if (decision !== 'approve') {
      return text(400, 'Bad request');
    }
    // Subset check only: ticked scopes must be requested AND grantable by the live role.
    const grantable = await loadGrantableScopes(db, user);
    const sel = selectScopes(form.getAll('scope'), pending.scopes, grantable);
    if (!sel.ok) {
      return back(sel.error);
    }
    const out = await approveAuthorizationRequest(db, {
      consentNonce: nonce,
      grantedScopes: sel.scopes,
      issuer,
      requestId,
      userId: user.id,
    });
    return leave(out.redirectUrl, pending.redirectUri, back);
  } catch (err) {
    if (err instanceof OAuthError) {
      return back(err.code === 'access_denied' ? 'not_active' : 'invalid_request');
    }
    throw err;
  }
}
