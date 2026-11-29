import { computePRRollup } from '@ai-agents-observability/db';

import type { ActionCtx } from './ctx';
import { type ActionOutcome, actionFail, actionOk } from './errors';
import { liveTx } from './roles';

/** F8: the rollup runs inside the transaction; Prisma's 5 s default is too tight for a big PR. */
const PR_LINK_TX_TIMEOUT_MS = 30_000;

export type PRLinkInput = { sessionId: string; prNumber: number };

const INVALID_PR = 'A valid PR number is required.';

function validInput(input: PRLinkInput): boolean {
  return input.sessionId.trim() !== '' && Number.isInteger(input.prNumber) && input.prNumber > 0;
}

// run-kind-exempt: one session by id, ownership checked inside the transaction.
// A developer linking a PR to their own CI session must be able to, and
// `computePRRollup` is the same code ingest's reprice job and the github-app
// webhook run, neither of which filters by run kind; a guarded client here would
// make the stored rollup depend on which of the three paths wrote it last.
const REASON = 'own session by id, ownership checked inline';

/** Manually links the actor's own session to a tracked PR in the session's repo, then recomputes the rollup. */
export async function linkSessionPR(
  ctx: ActionCtx,
  input: PRLinkInput,
): Promise<ActionOutcome<{ repoId: string; prNumber: number }>> {
  if (!validInput(input)) {
    return actionFail('invalid_input', INVALID_PR);
  }
  const sessionId = input.sessionId.trim();
  const prNumber = input.prNumber;
  const userId = ctx.actor.userId;

  return liveTx(
    ctx.allRunsDb(REASON),
    ctx,
    async (tx) => {
      const session = await tx.session.findFirst({
        select: { repoId: true },
        where: { sessionId, userId },
      });
      if (!session) {
        return actionFail('not_found', 'Session not found.');
      }
      if (!session.repoId) {
        return actionFail(
          'invalid_input',
          'This session has no repository context to link against.',
        );
      }
      const repoId = session.repoId;
      const pr = await tx.pullRequest.findUnique({
        select: { prNumber: true },
        where: { repoId_prNumber: { prNumber, repoId } },
      });
      if (!pr) {
        return actionFail('not_found', `PR #${prNumber} is not tracked for this repository yet.`);
      }
      await tx.sessionPRLink.upsert({
        create: { linkSource: 'MANUAL', prNumber, repoId, sessionId },
        update: {},
        where: { sessionId_repoId_prNumber: { prNumber, repoId, sessionId } },
      });
      await computePRRollup(tx, repoId, prNumber);
      return actionOk({ prNumber, repoId });
    },
    { timeoutMs: PR_LINK_TX_TIMEOUT_MS },
  );
}

/** Removes a MANUAL link (automatic links are owned by the pipeline). */
export async function unlinkSessionPR(
  ctx: ActionCtx,
  input: PRLinkInput,
): Promise<ActionOutcome<{ repoId: string; prNumber: number }>> {
  if (!validInput(input)) {
    return actionFail('invalid_input', INVALID_PR);
  }
  const sessionId = input.sessionId.trim();
  const prNumber = input.prNumber;
  const userId = ctx.actor.userId;

  return liveTx(
    ctx.allRunsDb(REASON),
    ctx,
    async (tx) => {
      const session = await tx.session.findFirst({
        select: { repoId: true },
        where: { sessionId, userId },
      });
      if (!session?.repoId) {
        return actionFail('not_found', 'Session not found.');
      }
      const repoId = session.repoId;
      const { count } = await tx.sessionPRLink.deleteMany({
        where: { linkSource: 'MANUAL', prNumber, repoId, sessionId },
      });
      if (count === 0) {
        return actionFail('conflict', 'Only manually-added links can be removed.');
      }
      await computePRRollup(tx, repoId, prNumber);
      return actionOk({ prNumber, repoId });
    },
    { timeoutMs: PR_LINK_TX_TIMEOUT_MS },
  );
}
