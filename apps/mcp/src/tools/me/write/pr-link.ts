import { linkSessionPR, unlinkSessionPR } from '@ai-agents-observability/actions';
import {
  meLinkSessionPullRequest,
  meUnlinkSessionPullRequest,
} from '@ai-agents-observability/schemas';

import type { ToolCtx } from '../../registry';
import { defineTool, hashBeforeImage, McpToolError, unwrapAction } from '../../registry';
import { OWN_SESSION_REASON, ownSession, ut } from './shared';

type Input = { session_id: string; repo: string; number: number };

/** The session is the caller's AND belongs to the named repo; returns the link as it is now. */
async function currentLink(ctx: ToolCtx, input: Input) {
  const { repoId } = await ownSession(ctx, input.session_id, { allRuns: true });
  if (!repoId) {
    throw new McpToolError(
      'invalid_input',
      'This session has no repository, so it cannot be linked to a pull request.',
    );
  }
  const db = ctx.allRunsDb(OWN_SESSION_REASON);
  const repo = await db.repo.findUnique({
    select: { githubName: true, githubOwner: true },
    where: { id: repoId },
  });
  const full = repo ? `${repo.githubOwner}/${repo.githubName}`.toLowerCase() : null;
  if (full !== input.repo.trim().toLowerCase()) {
    throw new McpToolError(
      'invalid_input',
      "That is not this session's repository. Use the repo that me_get_session shows.",
    );
  }
  const link = await db.sessionPRLink.findFirst({
    select: { linkSource: true },
    where: { prNumber: input.number, repoId, sessionId: input.session_id },
  });
  return { linkSource: link?.linkSource ?? null };
}

const image = (link: { linkSource: string | null }) =>
  hashBeforeImage({ linkSource: link.linkSource });

export const linkPullRequestTool = defineTool(
  meLinkSessionPullRequest,
  async (ctx, input) => {
    await currentLink(ctx, input);
    unwrapAction(
      await linkSessionPR(ctx.actionCtx(), { prNumber: input.number, sessionId: input.session_id }),
    );
    return {
      audit_log_id: null,
      result: { target_id: input.session_id },
      status: 'applied' as const,
    };
  },
  {
    async beforeImage(ctx, input) {
      return image(await currentLink(ctx, input));
    },
    async preview(ctx, input) {
      const link = await currentLink(ctx, input);
      return {
        beforeHash: await image(link),
        diff: [
          {
            after: ut(`${input.repo.trim()}#${input.number}`),
            before: ut(`${input.repo.trim()}#${input.number}`),
            field: 'pull_request',
          },
          { after: true, before: link.linkSource !== null, field: 'pull_request_linked' },
        ],
        targets: [input.session_id],
        will_change:
          'Link this session to the pull request. Cost attribution for that pull request is recomputed.',
      };
    },
  },
);

export const unlinkPullRequestTool = defineTool(
  meUnlinkSessionPullRequest,
  async (ctx, input) => {
    await currentLink(ctx, input);
    unwrapAction(
      await unlinkSessionPR(ctx.actionCtx(), {
        prNumber: input.number,
        sessionId: input.session_id,
      }),
    );
    return {
      audit_log_id: null,
      result: { target_id: input.session_id },
      status: 'applied' as const,
    };
  },
  {
    async beforeImage(ctx, input) {
      return image(await currentLink(ctx, input));
    },
    async preview(ctx, input) {
      const link = await currentLink(ctx, input);
      if (link.linkSource !== 'MANUAL') {
        throw new McpToolError(
          'conflict',
          'This link was found automatically, so it cannot be removed. Only links added by hand can.',
        );
      }
      return {
        beforeHash: await image(link),
        diff: [
          {
            after: ut(`${input.repo.trim()}#${input.number}`),
            before: ut(`${input.repo.trim()}#${input.number}`),
            field: 'pull_request',
          },
          { after: false, before: true, field: 'pull_request_linked' },
        ],
        targets: [input.session_id],
        will_change:
          'Remove the manual link between this session and the pull request. Cost attribution is recomputed.',
      };
    },
  },
);
