import { resolveTeamAccess } from '@ai-agents-observability/access';
import type { NextRequest } from 'next/server';
import { NextResponse } from 'next/server';
import { withRouteLogging } from '@/lib/api-logging';
import { AuditAction, writeAuditLog } from '@/lib/audit';
import { currentUser } from '@/lib/auth';
import { logger } from '@/lib/logger';
import { getPrisma } from '@/lib/prisma';
import { getRequestId } from '@/lib/request-context';
import { teamSlugFromParam } from '@/lib/team-path';
import { listActiveTeamSessions, resolveTeamVisibility } from '@/lib/team-queries';

export const dynamic = 'force-dynamic';
// E4: SSE endpoint — disable static optimization and keep the response alive.
// maxDuration is in seconds, MAX_STREAM_MS in milliseconds, and they are
// deliberately NOT equal: the stream closes itself at 240s so it always ends on
// its own terms, 30s inside the 270s platform ceiling. Keep that gap when
// tuning either one.
export const maxDuration = 270;

const POLL_INTERVAL_MS = 3000;
const RECHECK_EVERY_POLLS = 5; // access and opt-outs are re-read every 15s
const AUDIT_PERIOD_MS = 60 * 60 * 1000;
const MAX_STREAM_MS = 240_000; // 4 minutes — client reconnects via EventSource

// E4: Real-time session stream for team leads. Emits Server-Sent Events with
// snapshots of active (status='ACTIVE') sessions for visible team members.
// The stream polls the DB every 3s and emits a JSON snapshot. No WebSocket or
// Postgres LISTEN/NOTIFY infrastructure exists, so DB polling is the simplest
// approach. The client reconnects automatically via EventSource.
//
// Access is re-read while the stream is open: a removed lead is cut off, and a
// member who opts out disappears, within RECHECK_EVERY_POLLS polls.
//
// Audit: viewing is audited with VIEW_SESSION (fire-and-forget — a failed audit
// log should not kill the stream, since the stream only carries aggregate
// metadata, not transcript content). One row per viewer, team and hour: the
// client reconnects every few minutes, and a row per reconnect buried the rest
// of the log.
const auditedAt = new Map<string, number>();

function auditViewing(actorUserId: string, targetTeamId: string): void {
  const now = Date.now();
  for (const [key, ts] of auditedAt) {
    if (now - ts >= AUDIT_PERIOD_MS) {
      auditedAt.delete(key);
    }
  }
  const key = `${actorUserId}:${targetTeamId}`;
  if (auditedAt.has(key)) {
    return;
  }
  auditedAt.set(key, now);
  void writeAuditLog({ action: AuditAction.VIEW_SESSION, actorUserId, targetTeamId }).then((ok) => {
    if (!ok) {
      auditedAt.delete(key);
    }
  });
}

/** Test-only: forgets which viewings were audited. */
export function __clearViewingAudits(): void {
  auditedAt.clear();
}

/** Whose sessions the viewer may see right now, or null once they may not watch this team. */
async function currentVisibleIds(
  userId: string,
  slug: string,
): Promise<{ teamId: string; visibleIds: string[] } | null> {
  const db = getPrisma();
  const user = await db.user.findUnique({
    select: { deactivatedAt: true, orgRole: true },
    where: { id: userId },
  });
  if (!user || user.deactivatedAt) {
    return null;
  }
  const access = await resolveTeamAccess(db, { orgRole: user.orgRole, userId }, slug, 'lead');
  if (!access.ok) {
    return null;
  }
  const { teamId } = access.value;
  return { teamId, visibleIds: (await resolveTeamVisibility(teamId)).visibleIds };
}

export const GET = withRouteLogging(
  'team.sessions.stream',
  async (req: NextRequest, { params }: { params: Promise<{ slug: string }> }) => {
    const slug = teamSlugFromParam((await params).slug);

    const user = await currentUser();
    if (!user) {
      return new NextResponse('Unauthorized', { status: 401 });
    }

    // Resolve team and check team-lead role (same gate as the team sessions page):
    // the shared `lead` rule, i.e. active LEAD/MAINTAINER or ORG_ADMIN. It does not
    // say why it refused, so a refusal re-reads the team to keep this route's
    // 404 (no such team) vs 403 (not a lead) split.
    const access = await resolveTeamAccess(
      getPrisma(),
      { orgRole: user.orgRole, userId: user.id },
      slug,
      'lead',
    );
    if (!access.ok) {
      const exists = await getPrisma().team.findUnique({
        select: { id: true },
        where: { githubSlug: slug },
      });
      return new NextResponse(exists ? 'Forbidden' : 'Not found', { status: exists ? 403 : 404 });
    }
    const { teamId } = access.value;
    let { visibleIds } = await resolveTeamVisibility(teamId);
    const userId = user.id;
    let polls = 0;

    auditViewing(userId, teamId);

    const streamStart = Date.now();
    const encoder = new TextEncoder();

    const body = new ReadableStream<Uint8Array>({
      async start(controller) {
        let closed = false;

        function sendEvent(data: unknown) {
          if (closed) {
            return;
          }
          try {
            controller.enqueue(encoder.encode(`data: ${JSON.stringify(data)}\n\n`));
          } catch {
            closed = true;
          }
        }

        // Initial snapshot.
        try {
          const sessions = await listActiveTeamSessions(visibleIds);
          sendEvent({ sessions, ts: Date.now() });
        } catch (err) {
          logger.error(
            { err, reqId: getRequestId(), teamId },
            'team.sessions.stream.initial_failed',
          );
          sendEvent({ error: 'Failed to load active sessions', sessions: [], ts: Date.now() });
        }

        // Polling loop — use recursive setTimeout with a running guard so
        // overlapping DB polls cannot stack if a query takes longer than the
        // poll interval.
        let running = false;
        let timeoutId: ReturnType<typeof setTimeout> | undefined;

        function schedulePoll() {
          if (closed) {
            return;
          }
          timeoutId = setTimeout(pollOnce, POLL_INTERVAL_MS);
        }

        async function pollOnce() {
          if (closed || running) {
            schedulePoll();
            return;
          }
          running = true;

          if (Date.now() - streamStart > MAX_STREAM_MS) {
            sendEvent({ event: 'end', reason: 'max_duration' });
            try {
              controller.close();
            } catch {
              // already closed
            }
            closed = true;
            running = false;
            return;
          }

          try {
            polls += 1;
            if (polls % RECHECK_EVERY_POLLS === 0) {
              const current = await currentVisibleIds(userId, slug);
              if (!current || current.teamId !== teamId) {
                // Empties the table; the reconnect that follows is answered 403 or 404.
                sendEvent({ sessions: [], ts: Date.now() });
                closed = true;
                controller.close();
                return;
              }
              visibleIds = current.visibleIds;
            }
            const sessions = await listActiveTeamSessions(visibleIds);
            sendEvent({ sessions, ts: Date.now() });
          } catch (err) {
            logger.error(
              { err, reqId: getRequestId(), teamId },
              'team.sessions.stream.poll_failed',
            );
            sendEvent({
              error: 'Poll failed — showing last snapshot',
              sessions: [],
              ts: Date.now(),
            });
          } finally {
            running = false;
            schedulePoll();
          }
        }

        schedulePoll();

        // Clean up on abort (client disconnect).
        function onAbort() {
          closed = true;
          if (timeoutId !== undefined) {
            clearTimeout(timeoutId);
          }
          try {
            controller.close();
          } catch {
            // already closed
          }
        }

        req.signal.addEventListener('abort', onAbort, { once: true });
      },
    });

    return new NextResponse(body, {
      headers: {
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
        'Content-Type': 'text/event-stream',
        'X-Accel-Buffering': 'no',
      },
    });
  },
);
