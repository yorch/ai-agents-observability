// NEVER run against a shared database: it creates and deletes rows.
//
//   RUN_DB_TESTS=1 DATABASE_URL=postgresql://... bunx vitest run test/admin-guards.db.test.ts
import { createClient, type PrismaClient } from '@ai-agents-observability/db';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { type ActionCtx, webActionPolicy } from '../src/ctx';
import { updateJobConfig } from '../src/jobs';
import { retentionImpact, setTeamRetention } from '../src/retention';
import { setTeamRole } from '../src/roles';

const DATABASE_URL = process.env.DATABASE_URL;
const RUN = process.env.RUN_DB_TESTS === '1' && !!DATABASE_URL;
const DAY = 86_400_000;

describe.skipIf(!RUN)('admin write guards (real Postgres)', () => {
  let db: PrismaClient;
  let ctx: ActionCtx;
  let teamId: string;
  let memberId: string;
  const tag = `ag-${Math.random().toString(36).slice(2, 10)}`;
  const userIds: string[] = [];
  const job = 'compute-effectiveness';

  const mkUser = async (name: string, data: object) => {
    const u = await db.user.create({
      data: { displayName: name, githubLogin: `${tag}-${name}`, ...data },
    });
    userIds.push(u.id);
    return u.id;
  };
  const transcript = (userId: string, ageDays: number) =>
    db.session.create({
      data: {
        agentType: 'CLAUDE_CODE',
        lastEventAt: new Date(),
        sessionId: crypto.randomUUID(),
        startedAt: new Date(),
        status: 'COMPLETED',
        transcriptS3Key: `transcripts/${tag}/${crypto.randomUUID()}`,
        transcriptUploadedAt: new Date(Date.now() - ageDays * DAY),
        userId,
      },
    });
  const guard = { defaultDays: 90, maxDays: 365 };

  beforeAll(async () => {
    db = createClient(DATABASE_URL as string);
    const team = await db.team.create({
      data: { githubId: BigInt(Date.now()), githubSlug: `${tag}/t`, name: 'Guarded team' },
    });
    teamId = team.id;
    const admin = await mkUser('admin', { orgRole: 'ORG_ADMIN' });
    memberId = await mkUser('member', { primaryTeamId: teamId });
    ctx = {
      actor: { channel: { kind: 'web' }, userId: admin },
      allRunsDb: () => db,
      db,
      meta: { ip: null, userAgent: null },
      now: () => new Date(),
      policy: webActionPolicy(),
    };
    for (const age of [1, 10, 40, 120]) {
      await transcript(memberId, age);
    }
  });

  afterAll(async () => {
    await db.session.deleteMany({ where: { userId: { in: userIds } } });
    await db.auditLog.deleteMany({
      where: { OR: [{ actorUserId: { in: userIds } }, { targetTeamId: teamId }] },
    });
    await db.teamMember.deleteMany({ where: { teamId } });
    await db.user.deleteMany({ where: { id: { in: userIds } } });
    await db.team.delete({ where: { id: teamId } });
    await db.$disconnect();
  });

  const stored = async () =>
    (await db.team.findUniqueOrThrow({ where: { id: teamId } })).retentionDays;

  it('saves a shorter retention only after the current deletion count is confirmed', async () => {
    const set = (retentionDays: number | null, confirm?: string) =>
      setTeamRetention(ctx, { guard: { ...guard, confirm }, retentionDays, teamId });

    const asked = await set(7);
    expect(asked).toMatchObject({
      value: { confirmation: { count: 3, stale: false, teamName: 'Guarded team', token: '7:3' } },
    });
    expect(await stored()).toBeNull();

    // Another transcript ages past the window between asking and confirming.
    await transcript(memberId, 20);
    expect(await set(7, '7:3')).toMatchObject({
      value: { confirmation: { count: 4, stale: true, token: '7:4' } },
    });
    expect(await stored()).toBeNull();

    // A confirmation for one value does not carry to another.
    expect(await set(5, '7:4')).toMatchObject({ value: { confirmation: { token: '5:4' } } });

    expect(await set(7, '7:4')).toMatchObject({ value: { retentionDays: 7 } });
    expect(await stored()).toBe(7);

    // Lengthening deletes nothing more, so it saves at once.
    expect(await set(200)).not.toHaveProperty('value.confirmation');
    expect(await stored()).toBe(200);
  });

  it('says what a new retention would delete next to what is deleted anyway', async () => {
    const at = (retentionDays: number | null) =>
      retentionImpact(db, new Date(), { ...guard, retentionDays, teamId });
    const same = await at(200);
    expect(same).toMatchObject({ count: same?.current, teamName: 'Guarded team' });
    const shorter = await at(1);
    expect(shorter?.current).toBe(same?.current);
    expect(shorter?.count).toBeGreaterThan(same?.count as number);
    expect(
      await retentionImpact(db, new Date(), {
        ...guard,
        retentionDays: 1,
        teamId: crypto.randomUUID(),
      }),
    ).toBeNull();
  });

  it('refuses to overwrite a job someone else changed', async () => {
    const before = { enabled: true, runHourUtc: 5, runMinuteUtc: 0 };
    await db.jobConfig.upsert({
      create: { jobName: job, ...before },
      update: before,
      where: { jobName: job },
    });
    const save = (runHourUtc: number, expected: typeof before) =>
      updateJobConfig(ctx, { enabled: true, expected, jobName: job, runHourUtc, runMinuteUtc: 0 });

    expect(await save(23, before)).toMatchObject({ ok: true });
    expect(await save(4, before)).toMatchObject({ code: 'conflict', ok: false });
    // "Run now" and the scheduler touch the row without making the editor stale.
    await db.jobConfig.update({ data: { runRequestedAt: new Date() }, where: { jobName: job } });
    expect(await save(6, { ...before, runHourUtc: 23 })).toMatchObject({ ok: true });
    await db.jobConfig.update({
      data: { runHourUtc: 5, runRequestedAt: null },
      where: { jobName: job },
    });
  });

  it('never gives a deactivated account lead access, and can still take it away', async () => {
    await db.teamMember.create({ data: { roleInTeam: 'LEAD', teamId, userId: memberId } });
    await db.user.update({ data: { deactivatedAt: new Date() }, where: { id: memberId } });
    expect(await setTeamRole(ctx, { role: 'MEMBER', teamId, userId: memberId })).toMatchObject({
      ok: true,
    });
    expect(await setTeamRole(ctx, { role: 'LEAD', teamId, userId: memberId })).toMatchObject({
      ok: false,
    });
  });
});
