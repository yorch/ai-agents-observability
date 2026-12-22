import { createHash, randomBytes } from 'node:crypto';
import { zstdCompressSync } from 'node:zlib';

import { createClient, type PrismaClient, withInteractiveOnly } from '@ai-agents-observability/db';
import { setQueriesDbForTesting } from '@ai-agents-observability/queries/db';
import {
  getRecentSecretExposures,
  getRedactionExposure,
} from '@ai-agents-observability/queries/security-queries';
import { redact } from '@ai-agents-observability/redaction';
import type { S3Client } from '@aws-sdk/client-s3';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { runBackfillRedaction } from '../src/jobs/backfill-redaction';
import { evalSecretExposure } from '../src/jobs/evaluate-alerts';
import { processTranscript } from '../src/lib/transcript-pipeline';

const DATABASE_URL = process.env.DATABASE_URL;
const RUN_DB_TESTS = process.env.RUN_DB_TESTS === '1' && !!DATABASE_URL;

const USER = '00000000-0000-4000-8000-0000000e0001';
const TOKEN = `ghp_${'a1B2c3D4e5'.repeat(4).slice(0, 36)}`;

/** What an ordinary session holds: thinking, a commit with its authors, an SSH remote. */
const ordinary = () => [
  {
    message: {
      content: [
        { signature: randomBytes(200).toString('base64'), thinking: '', type: 'thinking' },
        {
          id: 'toolu_1',
          input: { command: 'git log; git remote -v' },
          name: 'Bash',
          type: 'tool_use',
        },
      ],
    },
    type: 'assistant',
  },
  {
    message: {
      content: [
        {
          content:
            'Author: Dev <dev@acme.example>\nCo-Authored-By: Bot <bot@acme.example>\norigin git@github.com:acme/app.git',
          tool_use_id: 'toolu_1',
          type: 'tool_result',
        },
      ],
    },
    type: 'user',
  },
];

// From the bytes the client uploads to the numbers an admin acts on, on real rows.
describe.skipIf(!RUN_DB_TESTS)('the secret signal, end to end (real Postgres)', () => {
  let db: PrismaClient;
  const objects = new Map<string, Uint8Array>();
  const s3 = {
    send: async (cmd: { input: { Key: string } }) => ({
      Body: { transformToByteArray: async () => objects.get(cmd.input.Key) },
    }),
  } as unknown as S3Client;
  const since = new Date(Date.now() - 86_400_000);

  const clear = async () => {
    await db.session.deleteMany({ where: { userId: USER } });
    await db.user.deleteMany({ where: { id: USER } });
  };

  /** `flags` stands in for what an older ingest recorded; without it, today's are stored. */
  async function session(n: number, lines: unknown[], flags?: string[]): Promise<void> {
    const sessionId = createHash('md5').update(`secret-signal-${n}`).digest('hex');
    // The client redacts first, line by line.
    const upload = lines.map((l) => redact(JSON.stringify(l)).text).join('\n');
    const result = await processTranscript(zstdCompressSync(Buffer.from(upload)));
    objects.set(`t/${n}`, result.recompressed);
    await db.session.create({
      data: {
        agentType: 'CLAUDE_CODE',
        cwd: '/tmp',
        lastEventAt: new Date(),
        redactionFlags: flags ?? result.redactionFlags,
        sessionId,
        startedAt: new Date(),
        status: 'COMPLETED',
        transcriptS3Key: `t/${n}`,
        transcriptUploadedAt: new Date(),
        userId: USER,
      },
    });
  }

  beforeAll(async () => {
    db = createClient(DATABASE_URL as string);
    setQueriesDbForTesting(withInteractiveOnly(db), db);
    await clear();
    await db.user.create({ data: { displayName: 'Secret signal', id: USER } });
  });

  afterAll(async () => {
    await clear();
    await db.$disconnect();
  });

  const signal = async () => {
    const page = await getRedactionExposure(since, true);
    const alert = await evalSecretExposure(db, { threshold: 0 });
    return {
      alert: alert && { classes: alert.details.classes, count: alert.details.count },
      classes: page.classes,
      personal: page.sessionsWithPersonalData,
      recent: (await getRecentSecretExposures(since, true)).map((r) => r.redactionClasses),
      secrets: page.sessionsWithSecrets,
    };
  };

  it('says nothing about ordinary sessions, before and after a backfill', async () => {
    await session(1, ordinary());
    await session(2, ordinary(), []); // the client's redactions were not recorded
    await session(3, ordinary(), ['high-entropy-secret']); // the signature was
    await runBackfillRedaction(db, s3, 'b');
    expect(await signal()).toEqual({
      alert: null,
      classes: [],
      personal: 3,
      recent: [],
      secrets: 0,
    });
  });

  it('finds the sessions with a real secret, also one stored before the upgrade', async () => {
    const leak = { message: { content: `export GH=${TOKEN}` }, type: 'user' };
    await session(4, [...ordinary(), leak]);
    await session(5, [...ordinary(), leak], []);
    expect((await signal()).secrets).toBe(1);
    await runBackfillRedaction(db, s3, 'b');
    const github = { class: 'github-token', sessionsWithClass: 2 };
    expect(await signal()).toEqual({
      alert: { classes: [github], count: 2 },
      classes: [{ redactionClass: 'github-token', sessionCount: 2 }],
      personal: 5,
      recent: [['github-token'], ['github-token']],
      secrets: 2,
    });
  });
});
