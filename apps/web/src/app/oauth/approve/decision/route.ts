import {
  approveConfirmation,
  getConfirmationForApproval,
  OAuthError,
} from '@ai-agents-observability/oauth';

import { currentUser } from '@/lib/auth';
import { getConfig } from '@/lib/config';
import {
  approvalPath,
  approvalView,
  denyConfirmation,
  isUuid,
  refuseDecisionPost,
  withOAuthHeaders,
} from '@/lib/oauth-consent';
import { getPrisma } from '@/lib/prisma';
import { trustedClientIp } from '@/lib/request-meta';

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

/**
 * Record the human's decision on a tier-2 confirmation. Bound to the web session
 * (the MCP bearer is irrelevant), Origin-checked, and gated by the row's
 * single-use approval nonce. Approving only sets `approved_at`; it never performs
 * the write. The only redirect target is this app's own approval page.
 */
export async function POST(req: Request): Promise<Response> {
  const config = getConfig();
  if (!config.mcpPublicUrl) {
    return text(404, 'Not found');
  }
  const refused = refuseDecisionPost(req, config);
  if (refused) {
    return text(refused.status, refused.body);
  }

  let form: FormData;
  try {
    form = await req.formData();
  } catch {
    return text(
      400,
      'This form could not be read, so nothing was approved or denied. Open the link from your agent again.',
    );
  }
  const id = field(form, 'c');
  if (!isUuid(id)) {
    return text(
      400,
      'This form could not be read, so nothing was approved or denied. Open the link from your agent again.',
    );
  }
  const page = approvalPath(id) as string;
  const failed = see(approvalPath(id, 'invalid_request') as string);

  const user = await currentUser();
  if (!user) {
    return see(`/login?next=${encodeURIComponent(page)}`);
  }

  const decision = field(form, 'decision');
  const approvalNonce = field(form, 'approval_nonce');
  if (approvalNonce === '') {
    return failed;
  }
  // Request metadata for the audit row. `trustedClientIp` is the shared Nth-from-right
  // derivation (same as apps/mcp): X-Forwarded-For entries the client could have written
  // and X-Real-IP are never used, so the approver cannot choose the recorded address
  // (null when TRUSTED_PROXY_COUNT is 0). The user agent is untrusted and is bounded
  // where the row is written.
  const meta = { ip: trustedClientIp(req.headers), userAgent: req.headers.get('user-agent') };
  const db = getPrisma();
  try {
    if (decision === 'approve') {
      // The page offers no Approve button for a change it cannot show in full; a form
      // posted anyway is refused here.
      const pending = await getConfirmationForApproval(db, { id, userId: user.id });
      if (pending && !approvalView(pending.summary).complete) {
        return see(approvalPath(id, 'incomplete') as string);
      }
      await approveConfirmation(db, { approvalNonce, id, ...meta, userId: user.id });
      return see(page);
    }
    if (decision === 'deny') {
      // Fail closed: if the in-transaction audit insert fails the deny rolls back
      // and the user sees the same generic error as any other refused decision.
      let denied = false;
      try {
        denied = await denyConfirmation(db, { approvalNonce, id, ...meta, userId: user.id });
      } catch {
        denied = false;
      }
      return denied ? see(page) : failed;
    }
    return text(
      400,
      'This form could not be read, so nothing was approved or denied. Open the link from your agent again.',
    );
  } catch (err) {
    if (err instanceof OAuthError) {
      return failed;
    }
    throw err;
  }
}
