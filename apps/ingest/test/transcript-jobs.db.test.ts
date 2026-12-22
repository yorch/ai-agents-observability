import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { zstdCompressSync } from 'node:zlib';

import { createClient, type PrismaClient } from '@ai-agents-observability/db';
import type { S3Client } from '@aws-sdk/client-s3';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { runBackfillRedaction } from '../src/jobs/backfill-redaction';
import { runIndexTranscripts } from '../src/jobs/index-transcripts';
import { withJobRun } from '../src/jobs/job-run';
import { runSweepRetention } from '../src/jobs/sweep-retention';

const DATABASE_URL = process.env.DATABASE_URL;
const RUN_DB_TESTS = process.env.RUN_DB_TESTS === '1' && !!DATABASE_URL;

const USER = '00000000-0000-4000-8000-0000000d0001';
const A = '00000000-0000-4000-8000-0000000d000a';
const B = '00000000-0000-4000-8000-0000000d000b';
const KEY_A = `transcripts/${A}.jsonl.zst`;
const KEY_B = `transcripts/${B}.jsonl.zst`;

const said = (content: string, extra: object = {}) =>
  JSON.stringify({ message: { content }, type: 'user', ...extra });

// Against a real Postgres: the locks, the array binds and the row lock are the whole point.
describe.skipIf(!RUN_DB_TESTS)('transcript jobs (against a real Postgres)', () => {
  let db: PrismaClient;
  const objects = new Map<string, { body: Buffer; modified: Date }>();
  const put = (key: string, lines: string[], modified = new Date()) =>
    objects.set(key, { body: zstdCompressSync(Buffer.from(lines.join('\n'))), modified });

  const s3 = {
    send: async (cmd: { constructor: { name: string }; input: Record<string, unknown> }) => {
      switch (cmd.constructor.name) {
        case 'GetObjectCommand': {
          const object = objects.get(cmd.input.Key as string);
          if (!object) {
            throw new Error('NoSuchKey');
          }
          return { Body: { transformToByteArray: async () => object.body } };
        }
        case 'DeleteObjectCommand':
          objects.delete(cmd.input.Key as string);
          return {};
        case 'DeleteObjectsCommand': {
          const { Objects } = cmd.input.Delete as { Objects: { Key: string }[] };
          for (const { Key } of Objects) {
            objects.delete(Key);
          }
          return { Deleted: Objects };
        }
        default:
          return {
            Contents: [...objects].map(([Key, o]) => ({ Key, LastModified: o.modified })),
          };
      }
    },
  } as unknown as S3Client;

  const index = () => runIndexTranscripts(db, s3, 'b');
  const sweep = () => runSweepRetention(db, s3, 'b', 90, 365);
  const rows = (sessionId: string) =>
    db.$queryRaw<{ content_text: string; message_idx: number; role: string; ts: Date | null }[]>`
      SELECT message_idx, role, ts, content_text FROM transcript_index
      WHERE session_id = ${sessionId}::uuid ORDER BY message_idx
    `;
  const upload = (sessionId: string, key: string, at: Date) =>
    db.session.update({
      data: { transcriptS3Key: key, transcriptUploadedAt: at },
      where: { sessionId },
    });
  const clear = async () => {
    await db.session.deleteMany({ where: { userId: USER } });
    await db.user.deleteMany({ where: { id: USER } });
  };

  beforeAll(() => {
    db = createClient(DATABASE_URL as string);
  });

  beforeEach(async () => {
    objects.clear();
    await clear();
    await db.user.create({
      data: { displayName: 'Transcript jobs', githubLogin: 'transcript-jobs-test', id: USER },
    });
    for (const sessionId of [A, B]) {
      await db.session.create({
        data: {
          agentType: 'CLAUDE_CODE',
          cwd: '/tmp',
          lastEventAt: new Date(),
          sessionId,
          startedAt: new Date(),
          status: 'COMPLETED',
          userId: USER,
        },
      });
    }
  });

  afterAll(async () => {
    await clear();
    await db.$disconnect();
  });

  it('indexes what an agent really writes, under the turn numbers the viewer uses', async () => {
    put(KEY_A, [
      JSON.stringify({ summary: 's', type: 'summary' }),
      said('where is the bug', { timestamp: '2026-05-01T10:00:00.000Z' }),
      'not json',
      JSON.stringify({
        message: { content: [{ text: 'in the parser', type: 'text' }] },
        timestamp: 'garbage',
        type: 'assistant',
      }),
      said('a nul \u0000 here'),
    ]);
    await upload(A, KEY_A, new Date());
    await index();
    expect(await rows(A)).toEqual([
      {
        content_text: 'where is the bug',
        message_idx: 1,
        role: 'user',
        ts: new Date('2026-05-01T10:00:00.000Z'),
      },
      { content_text: 'in the parser', message_idx: 2, role: 'assistant', ts: null },
      { content_text: 'a nul  here', message_idx: 3, role: 'user', ts: null },
    ]);
  });

  it('indexes a transcript with more messages than one statement can bind', async () => {
    put(
      KEY_A,
      Array.from({ length: 17_000 }, (_, i) => said(`message ${i}`)),
    );
    await upload(A, KEY_A, new Date());
    await index();
    expect(await rows(A)).toHaveLength(17_000);
  });

  it('indexes again after a new upload, and only then', async () => {
    put(KEY_A, [said('first')]);
    await upload(A, KEY_A, new Date('2026-05-01T10:00:00Z'));
    await index();

    put(KEY_A, [said('changed without an upload')]);
    await index();
    expect((await rows(A)).map((r) => r.content_text)).toEqual(['first']);

    put(KEY_A, [said('first'), said('second')]);
    await upload(A, KEY_A, new Date('2026-05-01T11:00:00Z'));
    await index();
    expect((await rows(A)).map((r) => r.content_text)).toEqual(['first', 'second']);
  });

  it('a migrated install re-indexes placeholders, and keeps old rows it cannot replace', async () => {
    await upload(A, KEY_A, new Date());
    await upload(B, KEY_B, new Date());
    put(KEY_A, [said('now found')]);
    await db.$executeRaw`
      INSERT INTO transcript_index (session_id, message_idx, role, content_text, indexed_at)
      VALUES (${A}::uuid, -1, '__empty__', ' ', NULL), (${B}::uuid, 0, 'user', 'kept', NULL)
    `;
    const sql = readFileSync(
      join(import.meta.dirname, '../../../packages/db/sql/migrations/0009_ingest_jobs_repair.sql'),
      'utf8',
    );
    await db.$executeRawUnsafe(sql.match(/^DELETE FROM .*$/m)?.[0] as string);
    expect(await rows(A)).toHaveLength(0);
    await index();
    expect((await rows(A)).map((r) => r.content_text)).toEqual(['now found']);
    expect((await rows(B)).map((r) => r.content_text)).toEqual(['kept']);
  });

  it('retention removes the indexed text with the transcript, and orphaned text too', async () => {
    put(KEY_A, [said('old')]);
    await upload(A, KEY_A, new Date());
    await index();
    expect(await rows(A)).toHaveLength(1);
    await upload(A, KEY_A, new Date(Date.now() - 100 * 86_400_000));
    await db.$executeRaw`
      INSERT INTO transcript_index (session_id, message_idx, role, content_text)
      VALUES (${B}::uuid, 0, 'user', 'left behind earlier')
    `;
    await sweep();
    expect(objects.has(KEY_A)).toBe(false);
    expect(await rows(A)).toHaveLength(0);
    expect(await rows(B)).toHaveLength(0);
  });

  it('backfill-redaction corrects the flags of old sessions, also wrong ones', async () => {
    put(KEY_A, [said('[REDACTED:github-token] and [REDACTED:email]')]);
    put(KEY_B, [said('[REDACTED:jwt]')]);
    await upload(A, KEY_A, new Date());
    await upload(B, KEY_B, new Date());
    await db.session.update({ data: { redactionFlags: ['email'] }, where: { sessionId: A } });
    await db.session.update({
      data: { redactionFlags: ['foo', 'high-entropy-secret'] },
      where: { sessionId: B },
    });
    await runBackfillRedaction(db, s3, 'b');
    const flags = await db.session.findMany({
      orderBy: { sessionId: 'asc' },
      select: { redactionFlags: true, sessionId: true },
      where: { userId: USER },
    });
    expect(Object.fromEntries(flags.map((f) => [f.sessionId, f.redactionFlags]))).toEqual({
      [A]: ['email', 'github-token'],
      [B]: ['jwt'],
    });
  });

  it('backfill-redaction leaves the flags of a transcript uploaded while it was reading', async () => {
    put(KEY_A, [said('[REDACTED:jwt]')]);
    await upload(A, KEY_A, new Date());
    const racing = {
      send: async (cmd: Parameters<S3Client['send']>[0]) => {
        const out = await s3.send(cmd);
        await db.session.update({
          data: { redactionFlags: ['slack-token'], transcriptUploadedAt: new Date() },
          where: { sessionId: A },
        });
        return out;
      },
    } as unknown as S3Client;
    await runBackfillRedaction(db, racing, 'b');
    const { redactionFlags } = await db.session.findUniqueOrThrow({ where: { sessionId: A } });
    expect(redactionFlags).toEqual(['slack-token']);
  });

  it('the orphan sweep spares an object that may still be recorded on its session', async () => {
    put('transcripts/new.zst', [said('x')]);
    put('transcripts/old.zst', [said('x')], new Date(Date.now() - 2 * 3_600_000));
    await sweep();
    expect([...objects.keys()]).toEqual(['transcripts/new.zst']);
  });

  describe('withJobRun', () => {
    const JOB = 'lock-test-job';
    const runs = () => db.jobRun.findMany({ where: { jobName: JOB } });

    beforeEach(() => db.jobRun.deleteMany({ where: { jobName: JOB } }));
    afterAll(() => db.jobRun.deleteMany({ where: { jobName: JOB } }));

    it('excludes an overlapping run in the same process', async () => {
      for (let i = 0; i < 10; i++) {
        let active = 0;
        let most = 0;
        const job = () =>
          withJobRun(db, JOB, undefined, async () => {
            most = Math.max(most, ++active);
            await new Promise((r) => setTimeout(r, 30));
            active--;
          });
        await Promise.all([job(), job(), job()]);
        expect(most).toBe(1);
      }
    });

    it('always frees the lock, under concurrent queries and after a failure', async () => {
      let ran = 0;
      for (let i = 0; i < 20; i++) {
        const noise = Promise.all(Array.from({ length: 15 }, () => db.$queryRaw`SELECT 1`));
        await withJobRun(db, JOB, undefined, async () => {
          ran++;
          if (i % 2) {
            throw new Error('boom');
          }
        });
        await noise;
      }
      expect(ran).toBe(20);
      const statuses = (await runs()).map((r) => r.status);
      expect(statuses.filter((s) => s === 'success')).toHaveLength(10);
      expect(statuses.filter((s) => s === 'error')).toHaveLength(10);
    });
  });
});
