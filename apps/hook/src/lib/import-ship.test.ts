import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { checkServerReady, postEventBatch, uploadTranscript } from './import-ship';

const SESSION = '5f0c1d52-8a3e-4b6f-9c1d-2e7a4b8d9f03';

let home: string;
let server: ReturnType<typeof Bun.serve> | undefined;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'aiot-import-ship-'));
});

afterEach(() => {
  server?.stop(true);
  rmSync(home, { force: true, recursive: true });
});

function serve(answer: () => Response): string {
  server = Bun.serve({
    fetch: (req) =>
      new URL(req.url).pathname === '/login' ? new Response('<html>sign in</html>') : answer(),
    port: 0,
  });
  return `http://127.0.0.1:${server.port}`;
}

// An import that believes a login page reports thousands of events as accepted.
describe('import against something that is not ingest', () => {
  for (const [name, answer] of [
    ['a redirect to a login page', () => Response.redirect('/login', 302)],
    ['an HTML 200', () => new Response('<html>sign in</html>')],
  ] as const) {
    it(`never reports ${name} as accepted`, async () => {
      const url = serve(answer);
      await expect(postEventBatch([], 'jwt', url)).rejects.toThrow('Not the ingest server');
      const transcript = join(home, 't.jsonl');
      writeFileSync(transcript, '{"type":"user"}\n');
      const uploaded = await uploadTranscript(SESSION, transcript, 'jwt', url);
      expect(uploaded).toMatchObject({ ok: false, reason: 'error' });
    });
  }

  it('fails the pre-flight check on a redirect', async () => {
    const url = serve(() => Response.redirect('/login', 302));
    const ready = await checkServerReady(url);
    expect(ready.ok).toBe(false);
  });
});
