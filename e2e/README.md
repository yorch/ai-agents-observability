# Browser tests

A few tests in a real Chromium, against the production build of `apps/web`, a real `apps/mcp` and a
real database. They cover the three flows where a mocked test has passed while a browser failed:

| File | Flow |
|---|---|
| `sign-in.e2e.ts` | password sign-in, expired access cookie, several tabs at once, sign-out |
| `sharing.e2e.ts` | share a session, open the link, audit log, revoke |
| `mcp-consent.e2e.ts` | agent registration, consent (approve and deny), token exchange, `tools/list`, one tier-2 write approved on the web |

## Run

```bash
export DATABASE_URL=postgresql://postgres:postgres@localhost:5432/ai_agents_observability
bun run test:e2e                      # everything, about 30 seconds once web is built
bun run test:e2e sharing              # one file; other Playwright arguments work too
```

- `DATABASE_URL` names a TimescaleDB server where the user may create databases. The tests never touch
  the database it names: `run.ts` creates `<name>_e2e`, and drops it at the end.
- The browser: `bunx playwright install chromium` once, or set `E2E_CHROMIUM_PATH` to a Chromium you have.
- No S3, ingest or GitHub is needed. `run.ts` answers the bucket check that `apps/mcp` makes at startup.
- Ports are free ones picked at each run. Two runs on the same `DATABASE_URL` at once do collide.
- After a failure, `e2e/results/` has the server logs and a screenshot of each open page.

These tests are not part of `bun run test` or the four local gates. CI runs them in the `e2e` job.

## Add a test

Only for something that depends on the browser itself: cookies, redirects, `Origin` and other headers it
sets, or several tabs. Anything else belongs in the unit or DB-gated tests, which are faster.

- Wait for something the page shows, never for a time. There are no retries.
- Give the test its own account in `data.ts`: signing out ends every web session of an account.
- Break the behaviour once and see the test fail before you trust it. A page that is refused later by its
  own background request can look the same as one the server refused.
