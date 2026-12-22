import { parseDayBound } from '@ai-agents-observability/schemas';
import { type NextRequest, NextResponse } from 'next/server';
import { withRouteLogging } from '@/lib/api-logging';
import { currentUser } from '@/lib/auth';
import { logger } from '@/lib/logger';
import { csvCell } from '@/lib/reporting';
import { getRequestId } from '@/lib/request-context';
import { agentParam, textParam } from '@/lib/route-params';
import { iterateSessions, type SessionRow } from '@/lib/sessions-queries';

export const dynamic = 'force-dynamic';

// A list, not an object: the formatter sorts object keys, and the order is the file format. New
// columns go last, so that a script reading by position keeps working.
const COLUMNS: [string, (s: SessionRow) => string | number][] = [
  ['cost_usd', (s) => s.costUsd],
  ['duration_seconds', (s) => s.durationSeconds ?? ''],
  ['ended_at', (s) => s.endedAt?.toISOString() ?? ''],
  ['event_count', (s) => s.eventCount],
  ['friction_score', (s) => s.frictionScore ?? ''],
  ['repo', (s) => s.repoName ?? ''],
  ['session_id', (s) => s.sessionId],
  ['shape_label', (s) => s.shapeLabel ?? ''],
  ['started_at', (s) => s.startedAt.toISOString()],
  ['status', (s) => s.status],
  ['agent', (s) => s.agentType],
];

/** The CSV one batch of sessions at a time, so a long history is never held in memory. */
async function* csvChunks(batches: AsyncIterable<SessionRow[]>): AsyncGenerator<string> {
  yield `${COLUMNS.map(([name]) => name).join(',')}\n`;
  for await (const sessions of batches) {
    yield sessions
      .map((s) => `${COLUMNS.map(([, cell]) => csvCell(cell(s))).join(',')}\n`)
      .join('');
  }
}

function toStream(chunks: AsyncGenerator<string>, reqId: string): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  return new ReadableStream({
    async cancel() {
      await chunks.return(undefined);
    },
    async pull(controller) {
      try {
        const { done, value } = await chunks.next();
        if (done) {
          controller.close();
        } else {
          controller.enqueue(encoder.encode(value));
        }
      } catch (err) {
        // The 200 is already sent. Breaking the connection is what tells the browser that the
        // file is incomplete.
        logger.error({ err, reqId }, 'me.export.stream_failed');
        controller.error(err);
      }
    },
  });
}

export const GET = withRouteLogging('me.export', async (req: NextRequest) => {
  const user = await currentUser();
  if (!user) {
    return new NextResponse('Unauthorized', { status: 401 });
  }

  const sp = req.nextUrl.searchParams;

  const text = (key: string) => textParam(sp.get(key) ?? undefined);

  const repo = text('repo');
  const status = text('status');
  const shape = text('shape');
  const agent = agentParam(sp.get('agent'));
  const dateFrom = parseDayBound(sp.get('from'), 'start');
  const dateTo = parseDayBound(sp.get('to'), 'end');
  const bandRaw = sp.get('band');
  const frictionBand =
    bandRaw === 'low' || bandRaw === 'medium' || bandRaw === 'high' ? bandRaw : undefined;
  const mode = text('mode');

  const batches = iterateSessions(user.id, {
    ...(repo ? { repo } : {}),
    ...(status ? { status } : {}),
    ...(dateFrom ? { dateFrom } : {}),
    ...(dateTo ? { dateTo } : {}),
    ...(shape ? { shapeLabels: [shape] } : {}),
    ...(agent ? { agentTypes: [agent] } : {}),
    ...(frictionBand ? { frictionBand } : {}),
    ...(mode ? { mode } : {}),
  });

  return new NextResponse(toStream(csvChunks(batches), getRequestId()), {
    headers: {
      'Content-Disposition': 'attachment; filename="sessions.csv"',
      'Content-Type': 'text/csv; charset=utf-8',
    },
  });
});
