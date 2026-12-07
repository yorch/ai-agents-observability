// A small in-memory stand-in for the Prisma delegates this package touches. It
// implements just enough of `where` (equality, null, comparison operators, in/notIn,
// AND/OR/NOT, compound unique keys, `none` relation filters) to run the real
// functions end to end. `updateMany` is one synchronous step, so it is atomic
// exactly like the single conditional UPDATE the production code relies on.
//
// `$transaction` snapshots every table and restores it if the callback throws.

import type { DbOrTx } from '@ai-agents-observability/oauth';

type Row = Record<string, unknown>;
type Where = Record<string, unknown>;

const RELATIONS: Record<string, Record<string, { table: string; fk: string }>> = {
  oAuthClient: {
    authorizationCodes: { fk: 'clientId', table: 'oAuthAuthorizationCode' },
    authorizationRequests: { fk: 'clientId', table: 'oAuthAuthorizationRequest' },
    confirmations: { fk: 'clientId', table: 'oAuthConfirmation' },
    consents: { fk: 'clientId', table: 'oAuthConsent' },
    tokens: { fk: 'clientId', table: 'oAuthToken' },
  },
};

const COMPOUND: Record<string, string[]> = { userId_clientId: ['userId', 'clientId'] };

function isDate(v: unknown): v is Date {
  return v instanceof Date;
}

function cmpVal(v: unknown): number | string {
  return isDate(v) ? v.getTime() : (v as number | string);
}

function cmpOrder(a: unknown, b: unknown): number {
  const x = cmpVal(a);
  const y = cmpVal(b);
  return x < y ? -1 : x > y ? 1 : 0;
}

function eq(a: unknown, b: unknown): boolean {
  if (isDate(a) && isDate(b)) {
    return a.getTime() === b.getTime();
  }
  return (a ?? null) === (b ?? null);
}

export class FakeDb {
  tables: Record<string, Row[]> = {};
  auditContexts: Row[] = [];
  private auditSeq = 1;
  /** Stamps `audit_log.ts` (the DB default `now()`); the harness points it at its clock. */
  now: () => Date = () => new Date();
  /** Queries answered by `$queryRaw`, for the advisory-lock test. */
  rawResult: unknown = [{ locked: true }];

  constructor() {
    for (const name of [
      'oAuthClient',
      'oAuthAuthorizationRequest',
      'oAuthAuthorizationCode',
      'oAuthToken',
      'oAuthConsent',
      'oAuthConfirmation',
      'user',
      'auditLog',
    ]) {
      this.tables[name] = [];
    }
  }

  asDb(): DbOrTx {
    return this as unknown as DbOrTx;
  }

  rows(name: string): Row[] {
    return this.tables[name] as Row[];
  }

  /** First row of a table (or the first matching `pred`); throws when absent. */
  one(name: string, pred: (r: Row) => boolean = () => true): Row {
    const row = this.rows(name).find(pred);
    if (!row) {
      throw new Error(`no row in ${name}`);
    }
    return row;
  }

  private match(table: string, row: Row, where: Where | undefined): boolean {
    if (!where) {
      return true;
    }
    for (const [key, cond] of Object.entries(where)) {
      if (cond === undefined) {
        continue;
      }
      if (key === 'AND') {
        const list = Array.isArray(cond) ? cond : [cond];
        if (!list.every((w) => this.match(table, row, w as Where))) {
          return false;
        }
        continue;
      }
      if (key === 'OR') {
        if (!(cond as Where[]).some((w) => this.match(table, row, w))) {
          return false;
        }
        continue;
      }
      if (key === 'NOT') {
        const list = Array.isArray(cond) ? cond : [cond];
        if (list.some((w) => this.match(table, row, w as Where))) {
          return false;
        }
        continue;
      }
      const compound = COMPOUND[key];
      if (compound) {
        const c = cond as Row;
        if (!compound.every((f) => eq(row[f], c[f]))) {
          return false;
        }
        continue;
      }
      if (table === 'auditLog' && key === 'context') {
        // `context: { is: { channel } }` over the side table (audit_log_context).
        const want = ((cond as Row).is ?? {}) as Row;
        const ctx = this.auditContexts.find((c) => c.auditLogId === row.id);
        if (!ctx || !Object.entries(want).every(([f, v]) => eq(ctx[f], v))) {
          return false;
        }
        continue;
      }
      const rel = RELATIONS[table]?.[key];
      if (rel) {
        const related = this.rows(rel.table).filter((r) => r[rel.fk] === row.id);
        if ('none' in (cond as Row) && related.length > 0) {
          return false;
        }
        continue;
      }
      if (cond !== null && typeof cond === 'object' && !isDate(cond) && !Array.isArray(cond)) {
        const c = cond as Row;
        const v = row[key];
        if ('gt' in c && !(v != null && cmpVal(v) > cmpVal(c.gt))) {
          return false;
        }
        if ('gte' in c && !(v != null && cmpVal(v) >= cmpVal(c.gte))) {
          return false;
        }
        if ('lt' in c && !(v != null && cmpVal(v) < cmpVal(c.lt))) {
          return false;
        }
        if ('lte' in c && !(v != null && cmpVal(v) <= cmpVal(c.lte))) {
          return false;
        }
        if ('contains' in c && !(typeof v === 'string' && v.includes(c.contains as string))) {
          return false;
        }
        if ('not' in c && eq(v, c.not)) {
          return false;
        }
        if ('in' in c && !(c.in as unknown[]).some((x) => eq(x, v))) {
          return false;
        }
        if ('notIn' in c && (c.notIn as unknown[]).some((x) => eq(x, v))) {
          return false;
        }
        continue;
      }
      if (!eq(row[key], cond)) {
        return false;
      }
    }
    return true;
  }

  private delegate(name: string) {
    const find = (args: { where?: Where | undefined }) =>
      this.rows(name).filter((r) => this.match(name, r, args.where));
    const withInclude = (row: Row | undefined, include?: Row): Row | null => {
      if (!row) {
        return null;
      }
      const out: Row = { ...row };
      if (include?.client) {
        out.client = this.rows('oAuthClient').find((c) => c.id === row.clientId);
      }
      if (include?.user) {
        const u = this.rows('user').find((x) => x.id === row.userId);
        out.user = u ? { ...u } : undefined;
      }
      return out;
    };
    return {
      count: async (args: { where?: Where } = {}) => find(args).length,
      create: async ({ data }: { data: Row }) => {
        const row: Row = { ...data };
        delete row.context;
        if (name === 'auditLog') {
          row.id = this.auditSeq++;
          row.ts ??= this.now();
          const ctx = (data.context as { create?: Row } | undefined)?.create;
          if (ctx) {
            this.auditContexts.push({ ...ctx, auditLogId: row.id });
          }
        } else if (
          row.id === undefined &&
          name !== 'oAuthConsent' &&
          name !== 'oAuthAuthorizationRequest'
        ) {
          row.id = crypto.randomUUID();
        }
        if (name === 'oAuthClient') {
          row.disabledAt ??= null;
          row.lastUsedAt ??= null;
          row.createdAt ??= new Date();
        }
        if (name === 'oAuthConsent') {
          row.revokedAt ??= null;
          row.grantedAt ??= new Date();
        }
        if (name === 'oAuthToken') {
          for (const f of [
            'usedAt',
            'revokedAt',
            'lastUsedAt',
            'revokedReason',
            'parentId',
            'tokenHash',
          ]) {
            row[f] ??= null;
          }
        }
        if (name === 'oAuthAuthorizationRequest') {
          row.completedAt ??= null;
        }
        if (name === 'oAuthAuthorizationCode') {
          row.consumedAt ??= null;
        }
        if (name === 'oAuthConfirmation') {
          row.approvedAt ??= null;
          row.consumedAt ??= null;
        }
        const unique = row.tokenHash ?? row.codeHash;
        if (unique !== undefined && unique !== null) {
          const key = row.tokenHash !== undefined ? 'tokenHash' : 'codeHash';
          if (this.rows(name).some((r) => r[key] === unique)) {
            throw new Error('unique violation');
          }
        }
        this.rows(name).push(row);
        return { ...row };
      },
      deleteMany: async (args: { where?: Where }) => {
        const doomed = new Set(find(args));
        this.tables[name] = this.rows(name).filter((r) => !doomed.has(r));
        return { count: doomed.size };
      },
      findFirst: async (args: { where?: Where; orderBy?: Row; select?: Row }) => {
        let list = find(args);
        if (args.orderBy) {
          const [[k, dir]] = Object.entries(args.orderBy) as [[string, string]];
          list = [...list].sort((a, b) => cmpOrder(a[k], b[k]) * (dir === 'desc' ? -1 : 1));
        }
        return list[0] ? { ...list[0] } : null;
      },
      findMany: async (args: {
        where?: Where;
        orderBy?: Row;
        distinct?: string[];
        take?: number;
      }) => {
        let list = find(args);
        if (args.orderBy) {
          const [[k, dir]] = Object.entries(args.orderBy) as [[string, string]];
          list = [...list].sort((a, b) => cmpOrder(a[k], b[k]) * (dir === 'desc' ? -1 : 1));
        }
        if (args.distinct) {
          const seen = new Set<unknown>();
          list = list.filter((r) => {
            const k = args.distinct?.map((f) => r[f]).join('|');
            if (seen.has(k)) {
              return false;
            }
            seen.add(k);
            return true;
          });
        }
        if (args.take !== undefined) {
          list = list.slice(0, args.take);
        }
        return list.map((r) => ({ ...r }));
      },
      findUnique: async (args: { where: Where; include?: Row }) =>
        withInclude(find(args)[0], args.include),
      update: async ({ where, data }: { where: Where; data: Row }) => {
        const row = find({ where })[0];
        if (!row) {
          throw new Error('record not found');
        }
        Object.assign(row, data);
        return { ...row };
      },
      updateMany: async ({ where, data }: { where?: Where; data: Row }) => {
        const hits = find({ where });
        for (const r of hits) {
          Object.assign(r, data);
        }
        return { count: hits.length };
      },
      upsert: async ({ where, create, update }: { where: Where; create: Row; update: Row }) => {
        const row = find({ where })[0];
        if (row) {
          Object.assign(row, update);
          return { ...row };
        }
        this.rows(name).push({ ...create });
        return { ...create };
      },
    };
  }

  get oAuthClient() {
    return this.delegate('oAuthClient');
  }
  get oAuthAuthorizationRequest() {
    return this.delegate('oAuthAuthorizationRequest');
  }
  get oAuthAuthorizationCode() {
    return this.delegate('oAuthAuthorizationCode');
  }
  get oAuthToken() {
    return this.delegate('oAuthToken');
  }
  get oAuthConsent() {
    return this.delegate('oAuthConsent');
  }
  get oAuthConfirmation() {
    return this.delegate('oAuthConfirmation');
  }
  get user() {
    return this.delegate('user');
  }
  get auditLog() {
    return this.delegate('auditLog');
  }

  $queryRaw = async () => this.rawResult;

  /**
   * The one raw write the package makes outside `$queryRaw`: the set-based token GC
   * (`DELETE FROM oauth_tokens ... NOT EXISTS ... LIMIT`). Emulated faithfully:
   * values are [cutoff, cutoff, limit].
   */
  $executeRaw = async (strings: TemplateStringsArray, ...values: unknown[]): Promise<number> => {
    if (!strings.join('?').includes('DELETE FROM oauth_tokens')) {
      throw new Error('FakeDb.$executeRaw: unsupported statement');
    }
    const cutoff = (values[0] as Date).getTime();
    const limit = values[2] as number;
    const tokens = this.rows('oAuthToken');
    const alive = new Set(
      tokens.filter((t) => (t.expiresAt as Date).getTime() >= cutoff).map((t) => t.familyId),
    );
    const doomed = tokens
      .filter((t) => (t.expiresAt as Date).getTime() < cutoff && !alive.has(t.familyId))
      .slice(0, limit);
    const ids = new Set(doomed.map((t) => t.id));
    this.tables.oAuthToken = tokens.filter((t) => !ids.has(t.id));
    return doomed.length;
  };

  // Transactions run one at a time, like row-lock serialisation in Postgres: a
  // second refresh of the same token waits for the first to commit, then sees its
  // child. The handle given to `fn` has no `$transaction`, so nested calls join it.
  private queue: Promise<unknown> = Promise.resolve();

  $transaction<T>(fn: (tx: FakeDb) => Promise<T>): Promise<T> {
    const run = async (): Promise<T> => {
      const snapshot = structuredClone(this.tables);
      const ctx = structuredClone(this.auditContexts);
      const tx = new Proxy(this, {
        get: (target, key) =>
          key === '$transaction' ? undefined : Reflect.get(target, key, target),
        has: (target, key) => (key === '$transaction' ? false : key in target),
      });
      try {
        return await fn(tx);
      } catch (err) {
        this.tables = snapshot;
        this.auditContexts = ctx;
        throw err;
      }
    };
    const result = this.queue.then(run, run);
    this.queue = result.catch(() => undefined);
    return result;
  }

  audits(action?: string): Row[] {
    return this.rows('auditLog').filter((r) => !action || r.action === action);
  }
}
