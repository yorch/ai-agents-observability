// Test fixture for queue-busy.test.ts — not shipped (nothing imports it).
// Holds the queue's write lock from a separate process: SQLite's busy handling blocks
// the calling thread, so contention can only be staged from another process. The hold
// is either a fixed time (a number of ms) or `signal`: until a line arrives on stdin
// (or a 30 s safety cap), so a test that needs "held past the deadline" does not have
// to guess a sleep length.
import { Database } from 'bun:sqlite';

const [dbPath, hold] = process.argv.slice(2);
const db = new Database(dbPath ?? '');
db.exec('PRAGMA journal_mode = WAL;');
db.exec('BEGIN IMMEDIATE');
// The timestamp lets the test reason about when the lock was actually taken, not
// about when its stdout happened to be read.
process.stdout.write(`locked ${Date.now()}\n`);
if (hold === 'signal') {
  const cap = Bun.sleep(30_000);
  const line = (async () => {
    for await (const _ of Bun.stdin.stream()) {
      return;
    }
  })();
  await Promise.race([cap, line]);
} else {
  await Bun.sleep(Number(hold));
}
db.exec('COMMIT');
db.close();
process.exit(0);
