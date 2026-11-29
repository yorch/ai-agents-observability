import { deleteScore, upsertScore } from '@ai-agents-observability/queries/scores';
import {
  capturedRubricVersion,
  parseRubricOutcome,
  parseRubricShape,
} from '@ai-agents-observability/schemas';

import type { ActionCtx } from './ctx';
import { type ActionOutcome, actionFail, actionOk } from './errors';
import { liveTx } from './roles';

export const MAX_FEEDBACK_NOTE_LENGTH = 1000;

export type SubmitFeedbackInput = {
  sessionId: string;
  sentiment?: string | null | undefined;
  note?: string | null | undefined;
  /** Raw rubric answers: anything that is not a current-rubric option means "no label". */
  rubricShape?: string | null | undefined;
  rubricOutcome?: string | null | undefined;
};

/**
 * The owner's own judgement of their own session: thumbs, note and the two
 * versioned rubric answers. The feedback row and the `scores` rows move
 * together in one transaction; an all-empty submission retracts everything.
 * Own-session only, checked inside the transaction.
 */
export async function submitSessionFeedback(
  ctx: ActionCtx,
  input: SubmitFeedbackInput,
): Promise<ActionOutcome<{ cleared: boolean }>> {
  const sessionId = input.sessionId.trim();
  if (!sessionId) {
    return actionFail('not_found', 'Session not found.');
  }
  const userId = ctx.actor.userId;
  const sentimentRaw = (input.sentiment ?? '').trim();
  const sentiment = sentimentRaw === 'up' || sentimentRaw === 'down' ? sentimentRaw : null;
  const note = (input.note ?? '').trim().slice(0, MAX_FEEDBACK_NOTE_LENGTH) || null;
  const shape = parseRubricShape(input.rubricShape ?? '');
  const outcome = parseRubricOutcome(input.rubricOutcome ?? '');

  return liveTx<{ cleared: boolean }>(ctx.db, ctx, async (tx) => {
    const session = await tx.session.findFirst({
      select: { sessionId: true },
      where: { sessionId, userId },
    });
    if (!session) {
      return actionFail('not_found', 'Session not found.');
    }

    if (sentiment === null && note === null && shape === null && outcome === null) {
      await tx.sessionFeedback.deleteMany({ where: { sessionId, userId } });
      await deleteScore('human_session_shape', sessionId, tx);
      await deleteScore('human_task_outcome', sessionId, tx);
      return actionOk({ cleared: true });
    }

    const rubricVersion = capturedRubricVersion();
    await tx.sessionFeedback.upsert({
      create: { note, rubricVersion, sentiment, sessionId, userId },
      update: { note, rubricVersion, sentiment, updatedAt: ctx.now() },
      where: { sessionId_userId: { sessionId, userId } },
    });
    await (shape === null
      ? deleteScore('human_session_shape', sessionId, tx)
      : upsertScore({ label: shape, scorerName: 'human_session_shape', subjectId: sessionId }, tx));
    await (outcome === null
      ? deleteScore('human_task_outcome', sessionId, tx)
      : upsertScore(
          { label: outcome, scorerName: 'human_task_outcome', subjectId: sessionId },
          tx,
        ));
    return actionOk({ cleared: false });
  });
}
