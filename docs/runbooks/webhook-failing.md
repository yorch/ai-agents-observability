# Runbook: GitHub Webhook Failing

## Symptoms

- GitHub PR comments (bot summaries) not appearing.
- GitHub App settings → Recent Deliveries showing failed deliveries (non-2xx responses).
- `apps/github-app` logs: `webhook.signature.invalid`, `webhook.handler.error`, or request timeouts.
- Session ↔ PR linking not completing (PR rollup data stale).

## Observe

**Metrics:** Grafana — http://localhost:3001 (see [on-call.md](../on-call.md))

```
Grafana: http://localhost:3001 (see on-call.md)
```

Prometheus scrapes `apps/github-app` at `/metrics`. Check `webhook_events_total` by event/status and `webhook_processing_duration_ms`; correlate with GitHub delivery logs and service logs.

**GitHub delivery log:** GitHub App settings → Advanced → Recent Deliveries.

**Service logs:**

```bash
docker compose --env-file .env.production -f docker-compose.infra.yml -f docker-compose.prod.yml logs -f github-app
```

**Health check:**

```bash
curl http://localhost:4001/health
```

## Diagnose

1. **Webhook secret mismatch?** — `GITHUB_APP_WEBHOOK_SECRET` in env must match what's set in GitHub App settings. Signature validation will reject every delivery.

2. **Service not reachable from GitHub?** — In local dev, check that smee.io relay is running (`bunx smee-client …`). In prod, check that the webhook URL is publicly routable.

3. **App not installed on the repository?** — GitHub only sends events for installed repos. Check GitHub App → Installations.

4. **PR bot comment permission missing?** — The GitHub App needs `Pull requests: Read & Write`. Check App permissions in GitHub settings.

5. **Handler failed, or the service died mid-way?** — GitHub shows these as delivered, because the service answers 202 before it processes. Look for `webhook.handler.error` and `webhook.delivery.stale` in the logs, a `webhook_deliveries_stale` gauge above 0, or list them:

   ```sql
   SELECT delivery_id, event_type, action, repo, status, received_at, error_text
   FROM webhook_deliveries
   WHERE status = 'error'
      OR (status = 'received' AND received_at < now() - interval '15 minutes')
   ORDER BY received_at DESC;
   ```

6. **Service does not start?** — `GITHUB_APP_PRIVATE_KEY must be the base64 of the .pem file` means the key cannot be parsed. See [github-app-setup.md](../github-app-setup.md) §5.

7. **Rate limited by GitHub API?** — Log lines will include `X-RateLimit-Remaining: 0`. Wait for the reset window or use a different installation token.

## Mitigate

- Fix the webhook secret and restart `apps/github-app`.
- For local dev: restart the smee relay and the github-app service.
- **Redeliver what was lost.** GitHub never redelivers by itself, and only lets you do it for 3 days: GitHub App → Advanced → Recent Deliveries → Redeliver. A redelivery keeps its delivery id. The service runs it again if the first attempt failed (`error`), was abandoned (`received` for over 15 minutes) or never arrived; it answers `duplicate: true` if it was already processed. An old delivery does not undo a merge.
- If PR rollups look wrong (cost, sessions, CI failures), restart `apps/github-app`. It recomputes every rollup that disagrees with its sessions and check runs at startup, and those of PRs merged in the last 30 days every 15 minutes (`pr.rollup.refreshed` in the logs).
- If session→PR linking is stale, run or wait for the PR-link backfill path in `apps/github-app/src/lib/backfill-pr-links.ts`.

## Escalate

If the GitHub App credentials (private key) are suspected compromised, rotate immediately via GitHub App settings → Private keys and update `GITHUB_APP_PRIVATE_KEY`. Escalate to the team lead. See [on-call.md](../on-call.md).
