# Deploying the MCP server

The MCP server (`apps/mcp`) is the OAuth 2.1 authorization server and the MCP endpoint
(`/mcp`). It runs as its own service on its own hostname, separate from the web app.
Behaviour and threat model: [`../mcp/DESIGN.md`](../mcp/DESIGN.md). User guide:
[`../mcp/README.md`](../mcp/README.md).

## Requirements at a glance

- Its own DNS name (for example `mcp.example.com`), served over HTTPS. Production refuses
  a non-`https` `MCP_PUBLIC_URL`.
- Exactly **one replica**. Sessions are held in process memory.
- A reverse proxy in front that sets `X-Forwarded-For`; `TRUSTED_PROXY_COUNT=1` for one
  proxy such as Traefik.
- The MCP migrations applied, through `20261203000000_profile_updated_audit` (the migrations
  runner does this on every deploy; see "Upgrading" below for the list).
- Its signing keypair, and `MCP_HMAC_KEY`, set before the service starts.

## DNS and hostnames

| Name | Points at | Set in |
|---|---|---|
| MCP host, e.g. `mcp.example.com` | the proxy in front of `mcp` | `DOMAIN_MCP` (Traefik) or your ingress |
| Web host, e.g. `observability.example.com` | the proxy in front of `web` | `APP_BASE_URL` on web |

The MCP host must be reachable by MCP clients. The web host must be reachable by the
user's browser, because consent and approval happen there.

## Environment variables

The service reads its configuration once at boot and refuses to start if a required value
is missing or malformed. The full list and defaults are in `apps/mcp/src/config.ts`.

### Required

| Variable | Purpose |
|---|---|
| `DATABASE_URL` | Postgres connection string (the same database as web and ingest). |
| `INGEST_URL` | Internal URL of ingest, used for the price table (for example `http://ingest:4000`). |
| `MCP_PUBLIC_URL` | Public origin of this service, the OAuth issuer. `https://…`, no trailing slash. |
| `WEB_PUBLIC_URL` | Public origin of the web app, where consent and approval pages live. No trailing slash. Must equal web's `APP_BASE_URL`. |
| `MCP_JWT_ED25519_PRIVATE_KEY` | PKCS8 PEM. Signs access tokens. Held only by this service. |
| `MCP_JWT_ED25519_PUBLIC_KEY` | SPKI PEM. Published at `/.well-known/jwks.json`. |
| `MCP_HMAC_KEY` | At least 32 characters. Root secret for derived purpose keys (cursors). |
| `S3_ENDPOINT`, `S3_BUCKET`, `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY` | Transcript storage. Read-only credentials are preferred. Boot fails if the bucket is unreachable. |
| `TRUSTED_PROXY_COUNT` | Number of reverse proxies in front. Required; `1` behind Traefik. There is no default, because `0` would make every client share one rate-limit bucket. |

### Public origins: they must agree with web

- `MCP_PUBLIC_URL` here must equal `MCP_PUBLIC_URL` in web's environment. Web uses it to
  build the consent page's issuer. If web lacks it, consent fails with an error.
- `WEB_PUBLIC_URL` here must equal `APP_BASE_URL` in web's environment. This service
  redirects browsers to `${WEB_PUBLIC_URL}/oauth/consent`; web checks requests against
  `APP_BASE_URL` in production.

### Optional

| Variable | Default | Purpose |
|---|---|---|
| `MCP_JWT_RETIRED_PUBLIC_KEYS` | none | JSON array `[{"kid","pem"}]` of previous public keys kept in JWKS during rotation. Keep each until every token it signed has expired (10 minutes plus skew). |
| `GITHUB_ALLOWED_ORG` | unset | When set, refresh families are capped at 30 days, since organisation membership is not re-checked. |
| `MCP_ALLOWED_ORIGINS` | none | Comma-separated browser origins allowed to call `/mcp`. Non-browser clients send no `Origin` and are unaffected. |
| `MCP_DB_POOL_MAX` | `10` | Postgres pool size (1 to 100). |
| `MCP_DB_STATEMENT_TIMEOUT_MS` | `15000` | Per-connection statement timeout for reads. |
| `S3_REGION` | `us-east-1` | |
| `S3_FORCE_PATH_STYLE` | `true` | Set `false` for virtual-host addressing. |
| `PORT` | `5000` | Listen port inside the container. |
| `LOG_LEVEL` | `info` | `trace` to `fatal`. |
| `TRANSCRIPT_RETENTION_DAYS`, `ORG_MAX_RETENTION_DAYS` | `365`, `730` | The same values as ingest, which enforces them. Used here to say how many transcripts a retention change would delete. |
| `GIT_SHA` / `COMMIT_SHA` | `dev` | Reported by `/health`. |

### Rate-limit knobs (per process)

All are per-process, because the server is single-replica, so they reset on restart. The
two durable exceptions are not knobs here: the transcript-search daily cap (200 calls per user
per 24 h) and the display-name limit (5 changes per user per 24 h, MCP only) count audit rows
in the database and survive restarts.

**Decision: the general limiters stay per-process and reset on restart.** The per-IP limits
(register, authorize, token, revoke, failed `/mcp` authentications) and the per-user limits
(protocol, initialize, tool-call classes, transcript bytes) live in `InMemoryRateLimiter`. This is
accepted, not an oversight:

- The server is a single replica (helm `Recreate`), so there is no second process whose
  counters could disagree. A durable store would buy nothing across replicas, because there
  are none.
- A restart only gives a key a fresh bucket; it can never lock anyone out. The worst case is
  that an abuser's spent budget is forgotten once per deploy or crash, which is bounded by how
  often the pod restarts, not by anything the abuser controls.
- The limits that must hold exactly (transcript search per day, display-name changes) are
  already durable, counted from audit rows. Everything left is abuse throttling on endpoints
  that are also protected by authentication, PKCE, single-use codes and strict refresh rotation.
- A Postgres-backed limiter would put a write on every unauthenticated request, which is the
  traffic the limiter exists to absorb.

Revisit if any of these change: the server runs more than one replica; restarts become frequent
enough that an abuser can reliably outlast a budget (watch the `mcp.oauth.*_rate_limited` and
`mcp.protocol_rate_limited` log lines for bursts that straddle restarts); or a limit becomes a
billing or compliance control rather than abuse throttling. The `RateLimiter` interface
(`apps/mcp/src/lib/rate-limit.ts`) is the seam for a durable implementation.

**IPv6 clients.** Unauthenticated per-IP limits key an IPv6 client by its /64, so each /64 gets
the normal budget above. The enclosing /48 additionally gets a ceiling of
`MCP_RATE_IPV6_PREFIX_CEILING_MULTIPLIER` times that budget (default 8), which bounds a client
that rotates /64s inside one site allocation. A request must fit both buckets, and either being
exhausted returns 429. IPv4 and IPv4-mapped IPv6 clients are keyed by their IPv4 address with
no ceiling. Raise the multiplier if a carrier or campus /48 with many legitimate users hits the
ceiling; lowering it to `1` makes the whole /48 share one /64-sized budget.

The per-(client, IP) token budgets (`MCP_RATE_TOKEN_PER_MIN_CLIENT`, `MCP_RATE_TOKEN_FAILURES_PER_15MIN`) have the same /48 ceiling per client. With the default multiplier 8 a whole /48 therefore gets at most 80 registrations/hour, 480 authorize/min, 240 token requests/min per IP and 80/min per client, 160 failed token requests/15 min per client and 1600/15 min in total, and 480 failed authentications/min on `/mcp`: 8 times what one IPv4 address gets. That is a deliberate relaxation, not parity with the pre-/64 behaviour (one /48 used to be one bucket). Eight /64s (a /56 holder owns 256) can exhaust a /48's ceiling and lock the other /64s of that /48 out until it refills (an hour for registration). Addresses that embed an IPv4 address (IPv4-mapped, SIIT, NAT64 `64:ff9b::/96`, IPv4-compatible, Teredo) are keyed by that IPv4 address, so a NAT64 ingress does not put every client in one bucket. A value that is not an IP shares one `unknown` bucket.

| Variable | Default |
|---|---|
| `MCP_RATE_REGISTER_PER_HOUR_IP` | 10 |
| `MCP_RATE_AUTHORIZE_PER_MIN_IP` | 60 |
| `MCP_RATE_TOKEN_PER_MIN_IP` | 30 |
| `MCP_RATE_TOKEN_PER_MIN_CLIENT` | 10 |
| `MCP_RATE_TOKEN_FAILURES_PER_15MIN` | 20 (failed token requests, keyed on IP and client; /48 ceiling per client) |
| `MCP_RATE_TOKEN_FAILURES_PER_15MIN_IP` | 200 (failed token requests, per IP ceiling across all clients) |
| `MCP_RATE_UNAUTH_MCP_PER_MIN_IP` | 60 (failed authentications only) |
| `MCP_RATE_IPV6_PREFIX_CEILING_MULTIPLIER` | 8 (see below) |
| `MCP_RATE_PROTOCOL_PER_MIN_USER` | 600 |
| `MCP_RATE_INITIALIZE_PER_MIN_USER` | 20 |
| `MCP_RATE_TOOL_CALLS_PER_MIN_USER` | 120 |
| `MCP_RATE_TOOL_EXPENSIVE_PER_MIN_USER` | 20 |
| `MCP_RATE_TOOL_WRITES_PER_MIN_USER` | 30 |
| `MCP_RATE_TRANSCRIPT_BYTES_PER_10MIN_USER` | 5242880 (5 MiB) |

## Generating keys

The web and MCP keypairs are separate on purpose: web never receives the MCP private key.

```bash
just dev-keys     # development: writes the keypairs to .env
just prod-keys    # production: writes to .env.production (ENV_FILE overrides)
```

Both run `bun run gen:keys`. It writes the **MCP** pair as `MCP_JWT_ED25519_PRIVATE_KEY`
and `MCP_JWT_ED25519_PUBLIC_KEY` and leaves the web pair alone. Re-running it replaces the
keys, which invalidates every outstanding access token and connection; plan a rotation
with `MCP_JWT_RETIRED_PUBLIC_KEYS` if that matters.

**`gen:keys` also generates `MCP_HMAC_KEY`** (at least 32 characters) when the target file
does not already hold a non-empty value; an existing one is left alone. The service
refuses to start without it.

## Docker Compose

The `mcp` service is part of `docker-compose.prod.yml` and is always defined there. It reads
its variables from the env file (`APP_ENV_FILE`, default `.env.production`). It depends on
`postgres`, `object-store` and the migrations runner.

For Traefik, add `docker-compose.traefik.yml`. The router is on `DOMAIN_MCP` and exposes
only:

- `GET /health`
- `/.well-known/*`
- `/oauth/*`
- `/mcp`

`/readyz` is **not** routed publicly. `DOMAIN_MCP` must be set when the overlay is used.
The overlay expects `MCP_PUBLIC_URL=https://${DOMAIN_MCP}`.

The compose file does not pin `TRUSTED_PROXY_COUNT`; set it in `.env.production` (1 behind the Traefik overlay). Without the overlay the host port is bound to `127.0.0.1` (`MCP_BIND`). Do not run more than one `mcp` container.

## Helm

The chart's `mcp` block is off by default (`mcp.enabled: false`). When enabled:

```yaml
mcp:
  enabled: true
  publicUrl: https://mcp.example.com          # required
  webPublicUrl: https://observability.example.com   # required
  trustedProxyCount: 1                        # required: proxies in front of mcp
secrets:
  mcpJwtPrivateKey: "…"                       # PEM
  mcpJwtPublicKey: "…"                        # PEM
  mcpHmacKey: "…"                             # 32+ characters
  mcpRetiredPublicKeys: ""                    # optional JSON array
```

The template fails to render if `publicUrl`, `webPublicUrl` or `trustedProxyCount` is unset, or if
`replicaCount` is set above `1`. It renders:

- `replicas: 1` with `strategy: Recreate`, so a rolling update never runs two pods;
- a liveness probe on `/health` and a readiness probe on `/readyz`;
- `MCP_PUBLIC_URL` and `APP_BASE_URL` for `web`, unless `web.env` sets them.

The chart creates a `Service` named `<fullname>-mcp` for the container. Route it through
your ingress for the paths listed above.

## Health and readiness

- `GET /health`: public liveness. No database call. Returns uptime and build version. Use
  this for load-balancer and ingress probes.
- `GET /readyz`: checks Postgres and S3 (3-second timeout each). For internal orchestrators
  only. Keep it off the public ingress.

## Upgrading an existing install

The MCP service ships with the stack, and it refuses to start without its configuration.

**`just prod-up` runs `just prod-check`, which fails until the `MCP_*` variables are set** in
`.env.production`: the keypair and `MCP_HMAC_KEY` (`just prod-keys` adds both),
`MCP_PUBLIC_URL`, `WEB_PUBLIC_URL`, and `TRUSTED_PROXY_COUNT`. Otherwise the `mcp`
container exits on boot and restarts in a loop. The other services are unaffected.

The MCP migrations are run by the migrations runner before services start. Six directories
belong to the MCP work: `20261128000000_mcp_oauth`, `20261129000000_grant_denied_audit`,
`20261130000000_oauth_fk_indexes`, `20261201000000_oauth_token_absolute_expiry`,
`20261202000000_stepup_denied_audit` and `20261203000000_profile_updated_audit`:

- `20261128000000_mcp_oauth`: the OAuth tables (clients, requests, codes, tokens,
  confirmations, consents).
- `20261129000000_grant_denied_audit`: adds the `GRANT_DENIED` value to the `AuditAction`
  enum, so a refused grant (for example a refused self-approval) is no longer audited as
  `GRANT_REQUESTED`.

Both only add objects or enum values; neither drops anything. Old web and ingest containers keep working against the migrated schema. A third migration, `20261130000000_oauth_fk_indexes`, adds FK-column indexes on the OAuth tables. `20261201000000_oauth_token_absolute_expiry` adds `oauth_tokens.absolute_expires_at` (backfilled from `expires_at`, so it can only shorten a family).

- `20261202000000_stepup_denied_audit`: adds the `MCP_STEPUP_DENIED` value to the `AuditAction`
  enum, written when a user denies a tier-2 approval.
- `20261203000000_profile_updated_audit`: adds the `PROFILE_UPDATED` value to the `AuditAction`
  enum, written for every profile change. Its MCP-channel rows are the count behind the
  display-name limit.

Both of the last two are a single `ALTER TYPE ... ADD VALUE IF NOT EXISTS` statement. Nothing
in them uses the new value, and they touch no table, so they take no table lock and need no
`lock_timeout`. They are safe to apply while `web`, `ingest` and `mcp` are running; the stop-writers
step below is only needed for the first release that adds the MCP tables.

**Stop writers first.** `mcp_oauth` has no `lock_timeout`: it takes locks on existing tables
(the enum and the `users` / `audit_log` foreign keys) and waits behind any open writer
transaction, while every new statement queues behind it. For the release that first adds
the MCP tables, stop or scale to zero `web`, `ingest` and `mcp` before the migrations
runner starts, then bring them back after it exits 0 (Helm: scale the three Deployments
to 0).

`20261128000000_mcp_oauth`, `20261129000000_grant_denied_audit`, `20261202000000_stepup_denied_audit` and `20261203000000_profile_updated_audit` have none. `20261130000000_oauth_fk_indexes` and `20261201000000_oauth_token_absolute_expiry` start with a **session-level** `SET lock_timeout` / `SET statement_timeout` (reset at the end of the file), so a later upgrade fails fast instead of queueing. (`SET LOCAL` would be a silent no-op: the runner does not wrap a migration directory in a transaction.) Verified against the real `prisma migrate deploy`.

**A migration directory is NOT atomic.** Prisma 7 applies the statements of a directory
without one enclosing transaction, so a failure part-way leaves the earlier statements in
place. Every statement in these directories is idempotent (`IF NOT EXISTS`, guarded `DO`
blocks), so after recovery a re-run converges.

**Recovery from `P3009`** (the runner reports a failed migration in `_prisma_migrations`,
for example after the lock wait timed out or the runner was killed): some statements of
that directory may already have been applied; they are idempotent. Mark it rolled back,
then re-run the runner with writers still stopped:

```bash
bunx prisma migrate resolve --rolled-back <migration_dir_name>   # e.g. 20261128000000_mcp_oauth
```

**Behaviour to know about.** There is no silent approval: the consent screen is always
rendered and approval is a POST carrying a single-use nonce; a `GET` never approves
anything. A remembered consent only pre-ticks the scopes granted before; for a new client
nothing is ticked.

**Operator kill switch.** To disable a hostile client everywhere (sets `disabled_at`,
revokes every token and consent), run inside the `mcp` container. The production image
ships the bundled script next to the server, `dist/disable-client.js`:

```bash
docker compose --env-file .env.production -f docker-compose.infra.yml -f docker-compose.prod.yml \
  exec mcp bun dist/disable-client.js <client_id>
```

(In Kubernetes: `kubectl exec deploy/<fullname>-mcp -- bun dist/disable-client.js <client_id>`. From a source checkout it is
`bun apps/mcp/scripts/disable-client.ts <client_id>`.) It exits 0 after disabling, 1 for an
unknown client and 2 for a malformed id. Find the id in the `client_id` field of the
`mcp.oauth.*` logs or in `oauth_clients`.

**Strict refresh rotation.** A refresh token is single use with no grace window. Presenting
an already-rotated token a second time revokes the whole token family and writes the
`MCP_TOKEN_REUSE_DETECTED` audit row (filter `/admin/audit` by it to see who and
which client; treat it as a security event). A client that retries a refresh whose response it lost, with the same
token, triggers exactly this and the user must re-authorize: clients must persist the new
refresh token before using it, and must not share one credential file between concurrent
processes.

**Env and proxy rules.** The knobs above (`MCP_DB_*`, `MCP_RATE_*`) are all optional with
defaults. `TRUSTED_PROXY_COUNT` is required with no default (1 behind the Traefik overlay;
`0` puts every client in one rate-limit bucket) and `X-Real-IP` is never read. In compose
the host port binds to `${MCP_BIND}` (default `127.0.0.1`), so without the Traefik overlay
the service is not reachable from other hosts; set `MCP_BIND` only when you front it
yourself.

Compose and Helm also give the web app `MCP_PUBLIC_URL`. With Compose, set its `APP_BASE_URL`
to the same value as `WEB_PUBLIC_URL`; elsewhere set both, or the consent and approval pages
will fail.

## Pool, timeouts and limits

- Pool: `MCP_DB_POOL_MAX` (default 10). Keep the sum across services within Postgres'
  `max_connections`: ingest uses up to 20 plus one per running job, and web and github-app
  up to 10 each, per replica.
- Reads time out after `MCP_DB_STATEMENT_TIMEOUT_MS` (default 15 s). Write transactions
  have a 10-second limit and a 5-second wait for a connection.
- Idle MCP sessions are dropped after 30 minutes.
- Requests bodies are capped at 1 MiB; tool results at 100 KiB (transcript pages 64 KiB).

## Logs and monitoring

The service logs JSON with pino. The main events:

| Event | Meaning |
|---|---|
| `mcp.request` | One line per HTTP request: `request_id`, `client_id`, `user_id`, `rpc_method`, `tool`, `status`, `duration_ms`, `http_method`. No bodies or arguments. |
| `mcp.insufficient_scope` | A tool call needed a scope the token lacks (HTTP 403 with challenge). |
| `mcp.denied` | A tier-2 request was denied; carries the request id. |
| `mcp.session_binding_mismatch` | A session id was used with a different token; the request was rejected and the session kept. |
| `mcp.origin_rejected` | A browser `Origin` not in the allow-list. |
| `mcp.protocol_rate_limited`, `mcp.oauth.*_rate_limited` | Rate limits hit. |
| `mcp.oauth.registrations_over_soft_threshold` | Daily dynamic-registration count above the soft alarm threshold. |
| `mcp.oauth_gc.done` / `mcp.oauth_gc.failed` | Hourly cleanup outcome. |
| `mcp.unhandled_error`, `mcp.oauth.unhandled_error` | Unexpected failures (answered with an opaque 500). |
| `mcp.read_not_audited`, `mcp.write_not_audited` | An audit row could not be written; the request failed closed. Page on these. |

Audit rows for OAuth events are written to the same `audit_log` as web's: consent granted,
token revoked, token reuse detected (alert-grade: a rotated refresh token was replayed and its family was revoked), and step-up approved.

**Alert rules for the new audit actions.** `MCP_STEPUP_DENIED` (a denied tier-2 approval) is read by the
`mcp_stepup_denied_burst` rule (see below). `PROFILE_UPDATED` deliberately has **no** rule: it is already
rate-limited (5 changes per rolling 24 h on the MCP channel), so a burst cannot happen. Step-up approve and
deny rows also record the browser's client IP (the Nth `X-Forwarded-For` entry from the right for `TRUSTED_PROXY_COUNT` = N, identical in web and mcp, validated as an IP; `NULL` when the count is 0, never `X-Real-IP`) and a length-bounded,
control-character-stripped user agent on the `audit_log` row.

Token reuse also raises the `mcp_token_reuse` alert (enabled by default, threshold 1 over 24 h, critical). It is evaluated by `ingest`'s `evaluate-alerts` job, so configure an alert channel in `/admin/alerts` to be notified; tune `threshold` / `windowHours` there (raising either is a tier-2 change over MCP).

The `mcp_stepup_denied_burst` alert (enabled by default, warn) fires when the same user has at least `threshold` (default 3) `MCP_STEPUP_DENIED` rows inside any `windowMinutes` (default 15) window. `evaluate-alerts` is a daily job, so the evaluator applies the window as a sliding window over everything since the **last successful `evaluate-alerts` run** (`job_runs`), reading from one `windowMinutes` earlier so a burst straddling two runs is counted whole. Each burst is judged exactly once: a window only counts when its newest denial is newer than that cursor, so overlapping reads never re-fire it. After skipped runs the cursor reaches back at most 7 days; with no prior success it falls back to `lookbackHours` (default 24). One open alert per rule (as for `mcp_token_reuse`); it resolves on the first run that finds no new burst. A rule evaluation that throws is logged and swallowed while the run still counts as successful, so that day is not re-read. The seed's `cadence_minutes` is 1440 and nothing reads it. Seeded by `packages/db/sql/migrations/0006_mcp_stepup_denied_burst_rule.sql`; it is in `SECURITY_RULE_TYPES`, so disabling, silencing or raising it is a tier-2 change over MCP.

The service exposes no `/metrics` endpoint. Monitor through the logs above and the
`/health`/`/readyz` probes.

## Alert webhook delivery (DNS rebinding)

Delivery lives in `apps/ingest/src/lib/notify/guard.ts` (`guardedPost`), the only code path
that POSTs to an alert target; web and MCP only validate and store. At send time it:

1. re-runs `validateAlertTarget` (scheme, port 443, Slack host pin, every resolved address public);
2. connects to the resolved IP literal via `pinAlertTargets` (`packages/actions/src/alert-pin.ts`),
   sending the original `Host` header and `tls.serverName`, so the runtime performs no second
   lookup and the certificate is still verified against the configured hostname;
3. refuses the whole delivery if any address in the answer is non-public (a mixed answer is the
   rebinding signature) and refuses a delivery if an address cannot be placed into the URL (for example a zone-id literal); it tries at most 3 validated addresses, falling back to the next one **only** when the failure provably happened before any request bytes were sent (TCP connect refused/unreachable, or a TLS handshake or certificate failure). A reset, closed socket, timeout or abort after connect is never retried, because the receiver may already have processed the POST;
4. never follows redirects (a 3xx is a failure).

Verified on Bun 1.4: fetch to an IP literal with `headers.Host` and `tls.serverName` connects to
the literal, sends the original Host, and fails certificate verification when the certificate
does not match the name.

Residual risk: with `HTTPS_PROXY` set, the proxy makes the connection (it gets the literal, so
DNS cannot rebind it, but its egress rules are what applies). A DNS owner can still choose which
public address is pinned, which is not an SSRF. The blind fixed-body POST with a status code in
the delivery log is the worst case if the policy itself is wrong. `allowInsecureDev` disables
the address checks and must not be set in production.

## Troubleshooting

- **`mcp` restart loop on boot**: read the log; it lists every missing or invalid variable.
  Usually a missing `TRUSTED_PROXY_COUNT`, `MCP_HMAC_KEY` shorter than 32 characters, an
  `http://` `MCP_PUBLIC_URL` in production, or an unreachable S3 bucket.
- **Clients get 404 on `/mcp` after a deploy**: expected. The session was in memory; the
  client re-initializes.
- **Consent page errors**: check `APP_BASE_URL` and `MCP_PUBLIC_URL` on web against the
  values above.
- **Every client shares one rate-limit bucket**: `TRUSTED_PROXY_COUNT` is `0` or the proxy
  does not set `X-Forwarded-For`.
