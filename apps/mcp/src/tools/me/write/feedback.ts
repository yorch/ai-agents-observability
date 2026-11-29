import { MAX_FEEDBACK_NOTE_LENGTH, submitSessionFeedback } from '@ai-agents-observability/actions';
import { meSubmitSessionFeedback } from '@ai-agents-observability/schemas';

import type { ToolCtx } from '../../registry';
import { defineTool, hashBeforeImage, unwrapAction } from '../../registry';
import { ownSession, ut } from './shared';

const RUBRIC_SCORERS = ['human_session_shape', 'human_task_outcome'] as const;

async function currentFeedback(ctx: ToolCtx, sessionId: string) {
  const userId = ctx.principal.userId;
  const row = await ctx.db.sessionFeedback.findFirst({
    select: { note: true, sentiment: true },
    where: { sessionId, userId },
  });
  const scores = await ctx.db.score.findMany({
    select: { label: true, scorerName: true },
    where: { scorerName: { in: [...RUBRIC_SCORERS] }, subjectId: sessionId },
  });
  const label = (name: string) => scores.find((s) => s.scorerName === name)?.label ?? null;
  return {
    note: row?.note ?? null,
    rubricShape: label('human_session_shape'),
    sentiment: row?.sentiment ?? null,
    taskOutcome: label('human_task_outcome'),
  };
}

export const submitFeedbackTool = defineTool(
  meSubmitSessionFeedback,
  async (ctx, input) => {
    unwrapAction(
      await submitSessionFeedback(ctx.actionCtx(), {
        note: input.note,
        rubricOutcome: input.task_outcome,
        rubricShape: input.rubric_shape,
        sentiment: input.sentiment,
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
      await ownSession(ctx, input.session_id);
      return hashBeforeImage(await currentFeedback(ctx, input.session_id));
    },
    async preview(ctx, input) {
      await ownSession(ctx, input.session_id);
      const before = await currentFeedback(ctx, input.session_id);
      const note = (input.note ?? '').trim().slice(0, MAX_FEEDBACK_NOTE_LENGTH) || null;
      const clearing =
        input.sentiment === undefined &&
        note === null &&
        input.rubric_shape === undefined &&
        input.task_outcome === undefined;
      return {
        beforeHash: await hashBeforeImage(before),
        diff: [
          { after: ut(input.sentiment), before: ut(before.sentiment), field: 'sentiment' },
          { after: ut(note), before: ut(before.note), field: 'note' },
          { after: ut(input.rubric_shape), before: ut(before.rubricShape), field: 'rubric_shape' },
          { after: ut(input.task_outcome), before: ut(before.taskOutcome), field: 'task_outcome' },
        ],
        targets: [input.session_id],
        will_change: clearing
          ? 'Clear your feedback on this session.'
          : 'Set your feedback on this session.',
      };
    },
  },
);
