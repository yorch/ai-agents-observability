# Runbook: Repair Over-counted Claude Code Usage

## What is wrong

Claude Code writes one transcript line per content block (thinking, text, each tool call), and
every line repeats the token usage of the whole API message. Hooks up to 3.3.0 sent a `Stop` with
that usage for each line, so stored tokens and cost are several times too high (1.8x to 7x in the
transcripts we checked). `aiot import` did the same. Other agents are not affected.

New hooks count each message once. This job corrects what is already stored. It is operator-run
and never scheduled.

It is not [`reprice-events`](../../DESIGN_DOC.md#65-ingest-scheduler-jobs), which recomputes cost from the
stored token counts. Here the counts themselves are wrong, and repricing keeps them.

## Before you start

1. **Upgrade the hook on developer machines first.** An old hook keeps sending surplus rows. That
   does no lasting harm: run the repair again later.
2. **Back up the database.** Surplus rows are deleted, and there is no undo.
3. Pick a quiet time, away from 06:10-06:15 UTC, when `link-turn-events` and
   `compute-cost-attribution` write to the same rows. Do not run it together with
   `reprice-events-apply`.
4. Transcripts are the only evidence for the repair and are deleted by retention (365 days by
   default). Sessions whose transcript is gone cannot be repaired, so do not put this off.

## 1. Report

```bash
curl -X POST -H "x-admin-secret: $ADMIN_SECRET" \
  http://localhost:4000/admin/jobs/repair-claude-usage/run
```

This only sets a flag: the scheduler starts the job within a minute. It writes nothing. Read the
result in the ingest logs:

```bash
docker compose -f docker-compose.app.yml logs ingest | grep repair-claude-usage
```

One line per session that would change (`would repair`, with tokens and cost `before` and `after`)
or that cannot be repaired, then a summary:

| Field | Meaning |
|---|---|
| `scanned` | Claude Code sessions with any token usage |
| `repairable` | Sessions holding surplus rows |
| `alreadyRight` | Nothing to do: sent by a new hook, or already repaired |
| `noTranscript` | No archived transcript (sharing off, or past retention). They stay too high |
| `unusableTranscript` | The object is missing, damaged, or not about this session. They stay too high |
| `failed` | Error on this session, for example the object store was down. Left as it was |
| `before`, `after` | Tokens and cost of all scanned sessions, now and after an apply |

## 2. Apply

```bash
curl -X POST -H "x-admin-secret: $ADMIN_SECRET" \
  http://localhost:4000/admin/jobs/repair-claude-usage-apply/run
```

For each repairable session, in one transaction:

- one `Stop` per API message stays, under the id the new hook gives it; the others are deleted;
- tool calls are linked to the row that stays, turns are renumbered, and the cost per tool is
  computed again;
- the session's token and cost totals, and any PR rollup it belongs to, are recomputed.

After the last session it refreshes the continuous aggregates that dashboards read.

A row's cost is computed again only if its token counts change. To apply new prices as well, run
`reprice-events` afterwards.

## If it stops half way

Run it again. Every session is repaired whole or not at all, repaired sessions are passed over,
and the aggregates are refreshed on every run. If any session failed, the run is marked `error` in
`/admin/jobs` and the log line `session failed` says why.

## Check

Run the report again: `repairable` should be 0. Then compare a session total with its events:

```sql
SELECT s.session_id, s.total_cost_usd, SUM(e.cost_usd) AS from_events
FROM sessions s JOIN events e USING (session_id)
WHERE s.agent_type = 'CLAUDE_CODE'
GROUP BY s.session_id, s.total_cost_usd
ORDER BY ABS(s.total_cost_usd - SUM(e.cost_usd)) DESC LIMIT 20;
```

## Good to know

- Spend charts for past periods drop. Tell people before they ask. Alerts that compare with past
  spend, such as `spend_spike`, start from the lower level.
- In a session with turns that are not in the transcript (`unmatchedRows` in its log line), those
  rows are kept as they are and turns are not renumbered.
- A resumed session that copied its history from another keeps the ids it has.
