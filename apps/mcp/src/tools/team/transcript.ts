import {
  allow,
  decideMemberTranscriptAccess,
  deny,
  type TeamAccess,
} from '@ai-agents-observability/access';
import { getMemberForTeam } from '@ai-agents-observability/queries/team-queries';
import { teamGetMemberSessionTranscript } from '@ai-agents-observability/schemas';

import { isUuid } from '../org/shared';
import { transcriptPage } from '../org/transcripts';
import { defineTool } from '../registry';
import { teamAccessFor } from './access';

type TranscriptAccess = TeamAccess & { ownerUserId: string; s3Key: string };

const leadStrict = teamAccessFor('lead_strict');

/**
 * A team member's transcript. Web parity (`/api/team/[slug]/member/[login]/transcripts/[id]`):
 * active LEAD/MAINTAINER only, NO ORG_ADMIN bypass (`lead_strict`; an admin who is not a lead
 * is a 404 and never reaches the scope step), the member must share transcripts with the
 * team (`canViewTranscripts`), and the session must be the member's own. Every refusal is
 * the same `not_found`. The `VIEW_TRANSCRIPT` row is written by the pipeline from the
 * decision before any byte is read, once per (actor, session, token).
 */
export const teamGetMemberSessionTranscriptTool = defineTool(
  teamGetMemberSessionTranscript,
  async (ctx, input) => {
    const access = ctx.access as TranscriptAccess;
    return transcriptPage(ctx, {
      cursor: input.cursor,
      key: access.s3Key,
      maxBytes: input.max_bytes,
      sessionId: input.session_id,
      signal: ctx.signal,
    });
  },
  {
    async resolveAccess(ctx, input) {
      const team = await leadStrict(ctx, input);
      if (!team.ok) {
        return team;
      }
      const member = await getMemberForTeam(team.value.teamId, input.login);
      const decided = decideMemberTranscriptAccess(
        team,
        member ? { canViewTranscripts: member.canViewTranscripts } : null,
      );
      if (!decided.ok || !member || !isUuid(input.session_id)) {
        return deny('not_found');
      }
      // run-kind-exempt: a cross-user transcript fetch scoped to one session id and gated
      // by role, the member's opt-in and the audit row; a run-kind filter would 404 a
      // session the lead is entitled to read.
      const session = await ctx
        .allRunsDb('grant-scoped transcript for one session id')
        .session.findFirst({
          select: { transcriptS3Key: true },
          where: { sessionId: input.session_id, userId: member.userId },
        });
      if (!session?.transcriptS3Key) {
        return deny('not_found');
      }
      return allow(
        { ...decided.value, ownerUserId: member.userId, s3Key: session.transcriptS3Key },
        decided.path,
        [
          {
            action: 'VIEW_TRANSCRIPT',
            actorUserId: ctx.principal.userId,
            targetSessionId: input.session_id,
            targetTeamId: team.value.teamId,
            targetUserId: member.userId,
          },
        ],
      );
    },
  },
);
