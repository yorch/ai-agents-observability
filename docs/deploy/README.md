# Deployment options

ai-agents-observability can be deployed several ways depending on your security, governance, and infrastructure constraints. This page is the entry point — pick the path that matches your constraints, then follow the linked runbook.

## Decision matrix

| Constraint | Primary path | Secondary | Runbook |
|---|---|---|---|
| **Standard / homelab** | Pre-built images from GHCR + Docker Compose | — | [README.md](../../README.md) |
| **Internal registry only** | Helm chart with `image.registry` set to internal | Registry sync recipe (below) | [kubernetes.md](./kubernetes.md) |
| **Supply-chain compliance** | cosign + SBOM + GitHub build provenance | Internal registry re-scan | [Verification](#verifying-supply-chain-attestations) |
| **Air-gapped / no outbound** | OCI tarball release + `docker load` | Helm chart with `pullPolicy: IfNotPresent` | [air-gapped.md](./air-gapped.md) |
| **Kubernetes mandate** | Helm chart | — | [kubernetes.md](./kubernetes.md) |
| **No external image trust** | Build from source | Helm chart with locally-built images | [build-from-source.md](./build-from-source.md) |
| **No container runtime** | Server binaries + web tarball | — | [binaries.md](./binaries.md) |
| **Hook binary distribution** | GitHub Releases | `curl \| sh` install script | [hook-binary.md](./hook-binary.md) |

## Available paths

### 1. Pre-built images + Docker Compose (default)

The standard path. Images are published to `ghcr.io/yorch/ai-agents-observability/*`
for each approved release. Production uses `.env.production`, never the host-native
`.env` development file.

```bash
just prod-init
just prod-keys
# Fill the remaining blank values and choose one release tag in .env.production.
just prod-check
just prod-up
```

The equivalent commands without `just` are:

```bash
python3 scripts/prod-env.py init
python3 scripts/prod-env.py keys
bun run gen:keys -- --env-file=.env.production
# Fill the remaining blank values, then:
python3 scripts/prod-env.py check
./scripts/check-object-store.sh .env.production
APP_ENV_FILE=.env.production docker compose --env-file .env.production \
  -f docker-compose.infra.yml -f docker-compose.prod.yml up -d
```

See [The production env file](#the-production-env-file) for what each step does. Next, create the
[first user and first admin](#first-user-and-first-admin).

Compose v2.30 or newer is required for raw service env files, which preserve literal
`$` characters in application secrets. Values Compose interpolates into the model
(such as bundled database and object-store credentials) must represent a literal `$` as `$$`.
See [README.md](../../README.md) for the full setup guide.

**Upgrading from the MinIO-based stack?** See [migrate-from-minio.md](./migrate-from-minio.md)
before pulling the new release. The bundled object store changed and existing data needs a copy.

For an existing Traefik instance, set `DOMAIN_APP`, `DOMAIN_INGEST`, `DOMAIN_GITHUB`,
and `DOMAIN_GRAFANA`, then run:

```bash
just prod-traefik-up
```

The Traefik overlay publishes no container ports on the host. It exposes web, GitHub
webhooks, ingest, and Grafana through HTTPS domains; PostgreSQL, the object store, and Prometheus
remain internal. Metrics routes are not exposed through Traefik. Only `/health`,
`/v1/events`, and `/v1/transcripts/:id` are routed on the ingest domain; the GitHub
service domain similarly allows only `/health` and `/webhooks/github`. Set
`INGEST_BASE_URL=https://$DOMAIN_INGEST` on developer machines.

The external Traefik `websecure` entrypoint must not trust arbitrary client-supplied
forwarded headers. Keep `forwardedHeaders.insecure` disabled; if another proxy is in
front of Traefik, configure its CIDRs with `forwardedHeaders.trustedIPs` instead.

### 2. Build from source

Clone the repo at a pinned tag and build all five images locally. No external image trust required.

```bash
just prod-source-up
```

See [build-from-source.md](./build-from-source.md).

### 3. Air-gapped (OCI tarball release)

For every approved release, CI publishes each image as an OCI archive (`.tar`) + checksums + SBOM to the GitHub Release. Download, verify, `docker load`, and deploy with no outbound network.

See [air-gapped.md](./air-gapped.md).

### 4. Kubernetes (Helm chart)

A Helm chart packages all five services + TimescaleDB + a bundled Garage object store. Supports internal registries, external DB/S3, ingress, and air-gapped deployments.

```bash
helm install ai-agents-observability deploy/helm/ai-agents-observability/ -f my-values.yaml
```

See [kubernetes.md](./kubernetes.md).

### 5. Server binaries + web tarball (no container runtime)

Ingest and github-app are compiled as standalone Bun binaries (~70 MB each). The web app is packaged as a Next.js standalone tarball (~16 MB, requires Node >= 26). Migrations still need Docker or Bun from source. Deploy directly on VMs, bare metal, or under systemd.

```bash
# Download from GitHub Releases
gh release download v1.0.0 --repo yorch/ai-agents-observability \
  --pattern "ingest-server-linux-x64" \
  --pattern "github-app-server-linux-x64" \
  --pattern "web-standalone-*.tar.gz"
```

See [binaries.md](./binaries.md).

### 6. Hook binary distribution

The `aiot` hook binary is published to GitHub Releases with per-platform binaries + checksums. Mac binaries are codesigned + notarized when Apple signing secrets are configured.

```bash
curl -fsSL https://raw.githubusercontent.com/yorch/ai-agents-observability/main/scripts/install.sh | bash
```

After install, `aiot install` runs delivery as two resident background services (the default) or, with `--mode on-demand`, as a short-lived drainer started by agent hooks, with no service registered. See [hook-binary.md](./hook-binary.md).

## First user and first admin

A new install has no accounts, and nobody is an org admin until you name one. Do this once the
stack is running.

**With `just`:**

```bash
just prod-user --email you@example.com --role org-admin
```

If you built the images yourself (`just prod-source-up`), run `just prod-source-user` with the same
arguments, so that your own image is used.

It asks for a password of at least 12 characters, twice, creates the account and makes it an org
admin. Then open the dashboard and sign in.

**Without `just`** (the `migrations` image carries the script):

```bash
APP_ENV_FILE=.env.production docker compose --env-file .env.production \
  -f docker-compose.infra.yml -f docker-compose.prod.yml \
  run --rm --no-deps migrations \
  bun run create-password-user.ts --email you@example.com --role org-admin
```

If you built the images yourself, add `-f docker-compose.self-hosted.yml` after
`docker-compose.prod.yml`, so that your own image is used.

**From a source checkout** (needs `DATABASE_URL`, which bun reads from `.env`):

```bash
bun run scripts/create-password-user.ts --email you@example.com --role org-admin
```

**On Kubernetes or with the server binaries:** see [kubernetes.md](./kubernetes.md#first-user-and-first-admin)
and [binaries.md](./binaries.md#first-user-and-first-admin).

**If you sign in with GitHub,** sign in once so that your account exists, then run the same command
with `--github-login <login> --role org-admin` and no `--email`.

The same command adds more email users: leave `--role` out for an ordinary member. To set a new
password for an existing user, run it with `--email` and `--reset-password`. With `--role` alone an
existing user keeps the password, and the command says so. To create the account from a script, pipe
the password in, once; `--password` also works but leaves it in the shell history. After the first admin, change roles in the dashboard under
**Admin → Org roles**. The command refuses to demote the only org admin.

Teams come from GitHub. They appear when a member signs in with GitHub, or when ingest runs its
team sync job with `GITHUB_SYNC_TOKEN` set. Accounts that only use email and password have no teams.

## HTTPS is required

Open the dashboard over HTTPS. In production the sign-in cookies are marked `Secure`, and browsers
do not store those for a plain `http://` address, so signing in there leads back to the login page.
The page shows a warning when this happens. The one exception is `http://localhost` on the same
machine, which an SSH tunnel also gives you:

```bash
ssh -L 3000:localhost:3000 your-server   # then open http://localhost:3000
```

Put a reverse proxy with a certificate in front of web (the [Traefik overlay](#1-pre-built-images--docker-compose-default)
does this), and set `APP_BASE_URL` to the `https://` address.

## The production env file

Python 3.8+ is required on the deploy host. `ENV_FILE=/path/to/env` selects another
file for every `just prod-*` recipe (`--env` for `scripts/prod-env.py`).

| Recipe | What it does |
|---|---|
| `just prod-init` | Creates the env file from the template (mode 600) and generates `POSTGRES_PASSWORD`, `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY`, `GRAFANA_PASSWORD` and `GITHUB_APP_WEBHOOK_SECRET`. An existing file is not changed. |
| `just prod-keys` | Fills those variables where empty or missing, then writes the Ed25519 pairs and `MCP_HMAC_KEY`. Existing values are never overwritten. Needs `bun`. |
| `just prod-check` | Fails on missing or empty required values, short, weak or rejected values and inline comments; warns on drift from the template. Then runs the object-store preflight and `docker compose config`. Every `prod-*-up` recipe runs it first. |
| `just prod-rotate NAME` | Replaces a rotatable secret. All the generated ones here are tagged `@norotate`, so it currently refuses each of them (see below). |

Values are never printed. `python3 scripts/prod-env.py check --fix` appends variables a
newer release added to the template.

Rules for the env file:

- **No comment on the same line as a value, and no quotes.** The application services load
  the file in Compose's raw mode, where `NAME=value # note` makes the note part of the
  value and quotes are kept. Do not `cp` the template for the same reason: its `# @...`
  tags are removed by `prod-init`.
- Use `scripts/prod-env.py`, not `scripts/env-tool.py` directly: the latter writes tag
  comments into the env file (including blank values appended by `check --fix`).
- **Existing data keeps its credentials.** `prod-keys` generates any missing or empty
  generated variable, including those tagged `@norotate`. If `./data/` already holds a
  stack and the env file is new, or lacks one of them, set the existing value yourself;
  a generated one will not match.
- Paste the generated `GITHUB_APP_WEBHOOK_SECRET` into the GitHub App, or replace it with
  the secret the App already uses.

Changing a generated secret by hand:

| Variable | How |
|---|---|
| `POSTGRES_PASSWORD` | `ALTER ROLE` in the database, then edit the env file |
| `S3_ACCESS_KEY_ID` / `S3_SECRET_ACCESS_KEY` | Delete the old Garage key first; see [object-store notes](./migrate-from-minio.md) |
| `GRAFANA_PASSWORD` | Change it in Grafana (the env value applies on first initialisation only), then edit the env file |
| `GITHUB_APP_WEBHOOK_SECRET` | Edit the env file and the GitHub App together |

### Upgrading an existing env file

Coming from 3.3.0 or earlier? Follow [the checklist](#upgrading-from-330-or-earlier).

`prod-up` runs `prod-check`, so an env file that started the stack before can be
rejected. Run `just prod-check` before upgrading. It fails when:

- any of these is missing or empty: `POSTGRES_USER`, `POSTGRES_PASSWORD`, `POSTGRES_DB`,
  `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY`, `GRAFANA_PASSWORD`, `JWT_ED25519_PRIVATE_KEY`,
  `JWT_ED25519_PUBLIC_KEY`, `MCP_PUBLIC_URL`, `WEB_PUBLIC_URL`,
  `MCP_JWT_ED25519_PRIVATE_KEY`, `MCP_JWT_ED25519_PUBLIC_KEY`, `MCP_HMAC_KEY`,
  `TRUSTED_PROXY_COUNT`, `GITHUB_APP_ID`, `GITHUB_APP_PRIVATE_KEY`,
  `GITHUB_APP_WEBHOOK_SECRET`;
- the object store still uses only `MINIO_ROOT_USER` / `MINIO_ROOT_PASSWORD` (copy the
  values to the `S3_*` names; `prod-keys` refuses to generate over them);
- `POSTGRES_PASSWORD` or `GRAFANA_PASSWORD` is under 12 characters,
  `S3_SECRET_ACCESS_KEY` or `GITHUB_APP_WEBHOOK_SECRET` under 16, or `MCP_HMAC_KEY`
  under 32;
- a secret holds a placeholder or default (`postgres`, `password`, `admin`, `grafana`,
  `minioadmin`, `devaccesskey`, `devsecretkey-change-me`, `changeme...`, and similar);
  this includes untagged secret-looking variables such as `ADMIN_SECRET`;
- a value is followed by a comment on the same line.

### Upgrading from 3.3.0 or earlier

One checklist for Compose and Kubernetes, in the order to do it. Where the two differ, the step
says so. Steps 1 to 8 are for the person who runs the server, on one day; step 9 is for every
developer; steps 10 to 12 come after that. Plan a few minutes without the dashboard in steps 3
and 4. Hooks keep their data and send it afterwards.

**1. Know who your org admin is.** Steps 6, 7, 8 and 10 are done in the dashboard under **Admin**,
which only an org admin sees. If there is none, step 6 makes one. You do not need `ADMIN_SECRET`:
it only protects the HTTP endpoints for jobs and health, which answer 404 without it.

**2. Get the new version and update your settings.** Do not start anything yet.

*Compose:* check out the tag of the new release in the directory you deploy from, because the
Compose files changed too. Then edit `.env.production`:

- Set all five `APP_IMAGE_*` to the new release. Add `APP_IMAGE_MCP` if it is missing. (Not needed
  if you build from source.)
- Set `TRUSTED_PROXY_COUNT` to the real number of reverse proxies in front of the services, `0` for
  none.
- PostgreSQL, the object store, Prometheus and Grafana now listen on `127.0.0.1` only. To reach
  one from another host, set `POSTGRES_BIND`, `S3_BIND`, `PROMETHEUS_BIND` or `GRAFANA_BIND` (for
  example `GRAFANA_BIND=0.0.0.0`), or use an SSH tunnel. Web, ingest and github-app still listen on
  every interface; `WEB_BIND`, `INGEST_BIND` and `GITHUB_APP_BIND` narrow them.
- Grafana no longer shows dashboards to visitors who have not signed in. Set
  `GRAFANA_ANONYMOUS_ENABLED=true` to allow it again.
- Each service now gets only the secrets it reads. If a Compose override of yours relies on the
  secret of another service, set it there.
- Run `just prod-check` until it passes. See [what it rejects](#upgrading-an-existing-env-file).

*Kubernetes:* edit your values file:

- If you pin image tags (`web.image.tag` and the others), set them all to the new release. Use the
  chart of that release for `helm upgrade`.
- `githubApp.enabled` is on only when `secrets.githubAppId` is set. If you use
  `secrets.useExistingSecret`, set `githubApp.enabled: true` to keep that service. `true` without
  the three `secrets.githubApp*` values makes the upgrade fail before anything changes.
- Set `TRUSTED_PROXY_COUNT` under `web.env` and `ingest.env`, and `mcp.trustedProxyCount`, to the
  real number of proxies.

*Both:* an invalid `GITHUB_APP_PRIVATE_KEY` now stops the github-app service from starting. If you
have lifecycle rules on the object store, exempt the prefix `pending-erasures/`: it holds the
deletions still to be done.

**3. Back up the database and the object store.**

*Compose:* stop the stack and copy its data. `sudo` is needed because the containers own the files.

```bash
just prod-down
sudo tar -czf ../aiot-before-upgrade.tar.gz data
```

*Kubernetes:* take a snapshot of the volumes of `<fullname>-postgres` and the object store with
your backup tool. If you have none, dump the bundled database, and copy the bucket with any S3
client:

```bash
kubectl exec -n ai-agents-observability ai-agents-observability-postgres-0 -- \
  sh -c 'pg_dump -Fc -U "$POSTGRES_USER" "$POSTGRES_DB"' > aiot-before-upgrade.dump
```

`pg_dump` warns about circular foreign keys; that is normal here. To restore, create an empty
database with `CREATE EXTENSION timescaledb`, then run `SELECT timescaledb_pre_restore()`,
`pg_restore`, and `SELECT timescaledb_post_restore()`.

*External database or S3:* use your provider's snapshot.

**4. Upgrade the server, before any hook.** Migrations run by themselves, in seconds.

*Compose:* use the same `prod-*-up` command as before.

```bash
just prod-pull     # not if you build from source
just prod-up       # or prod-source-up, prod-traefik-up, ...
just prod-ps       # every service is up, and healthy where it has a check
```

*Kubernetes:* see [Upgrading](./kubernetes.md#upgrading). The bundled database restarts once.

**5. Update the TimescaleDB extension:** run the command under
[Upgrading TimescaleDB](#upgrading-timescaledb). Not needed with an external database.

**6. Sign in as an org admin.** If nobody is one, name one now:
[First user and first admin](#first-user-and-first-admin). Open **Admin → Jobs**.

**7. Decide about the weekly report digest.** The upgrade turns `send-report-digest` off if it still
ran at 08:00 UTC, the time older versions set without asking. To have it sent to your alert
channels, turn it on in **Admin → Jobs**. It is then sent once a week, not daily.

**8. Correct old data.** On **Admin → Jobs**, under *One-off maintenance*, select **Run now** for
each of these. A job starts within a minute; reload the page to see its result.

| Job | What it corrects |
|---|---|
| `backfill-session-ends` | End times of old sessions, which were too early |
| `backfill-redaction` | Which old sessions are marked as containing a secret. Let it finish before you turn on the secret-exposure alert under **Admin → Alerts** |

`backfill-redaction` reads "Partly failed" if transcripts are missing from the object store. The
others are corrected all the same. The other jobs there are for step 10, or for price changes.

**9. Have every developer upgrade the hook and run `aiot install` again.** A new program with the old
agent settings misses events, for example failed tool calls. On each computer:

```bash
curl -fsSL https://raw.githubusercontent.com/yorch/ai-agents-observability/main/scripts/install.sh | bash
aiot install       # keeps the mode it was installed in
aiot status        # warns if an agent still has old settings
```

Then restart open agent sessions. Codex users with `[features] hooks = true` must also trust the new
hooks in Codex, under `/hooks`.

**10. Correct over-counted Claude Code usage.** Hooks up to 3.3.0 counted the same tokens several
times. Do this when most computers have the new hook, and do not put it off until transcripts have
been deleted by retention: they are the evidence.

1. Run `repair-claude-usage`. It changes nothing and says how many sessions it would correct and
   what that does to cost.
2. Back up the database again, as in step 3. The next job deletes rows and cannot be undone.
3. Run `repair-claude-usage-apply` and confirm.
4. When it has finished, run `repair-claude-usage` again. It should say "None left to repair".
   Sessions whose transcript is gone cannot be corrected and stay too high.

If old hooks were still sending, repeat this later. Details:
[repair-claude-usage](../runbooks/repair-claude-usage.md).

**11. Clear email addresses people set themselves** (GitHub sign-in only). Older versions did not check
them. Report first, then decide: [self-set-emails](../runbooks/self-set-emails.md).

**12. Tell people what they will notice.**

*Everyone*

- **Cost moves in both directions.** Past Claude Code cost drops after step 10. New sessions can cost
  more than before, because new hooks also count what subagents use. Alerts and budgets that compare
  with the past are affected until enough new data is in.
- **Tool counts drop by about half**, because each call was counted twice. Error rates read "not
  reported" until the hook is upgraded.
- **Search** finds old transcripts better after the next night, when `index-transcripts` has read all
  of them once. That run takes longer than usual.
- **Transcript sharing.** Members who hid their sessions from the team, but had left transcripts
  shared, no longer share transcripts either. They can change it under **Settings → Privacy**.
- **`aiot login`** sends the computer's name as the label of the token. Only its owner sees it.

*Org viewers*

- They no longer see figures about fewer than three developers. In a small organization many tables
  read "Hidden". They also no longer have activity by hour, the repo filter of Trends, or models per
  day. Org admins see everything.

*People who connected an agent client over MCP*

- Connections made earlier may hold only `me:read`. Remove the server in the client and add it again
  to approve more. Listing individual org sessions needs `org:sessions`, for org admins too.
- Unknown tool arguments are refused. `org_simulate_model_routing` needs `agent_type`, `from` and `to`.
  `org_search_transcripts` is for org admins only. Page cursors from before the upgrade do not work.
- Running the report digest or changing its schedule over MCP needs `admin:privilege` and approval on
  the web.
- In the team report, `sessionCount` in the `prs` view is now `visibleSessionCount`.

*Owners of scripts that read exports*

- The report CSV has the new columns `change` and `change_percent` and says "Cost" and "Active
  developers". The personal export has a last column `agent`.

**If the upgrade fails** in step 4, read the log of the migrations container and run the step again:
migrations continue where they stopped. To go back, stop the stack, restore the backup and start the
old version. The old version is not tested on an upgraded database.

### Upgrading TimescaleDB

`docker-compose.infra.yml` and the Helm chart pin the TimescaleDB image. The image also
carries the libraries of earlier extension versions, so a database keeps working on a newer
image, with the extension version it already had. After the image changes, update it, with
`-X` and as the first statement of the session:

```bash
docker compose --env-file .env.production -f docker-compose.infra.yml exec postgres \
  sh -c 'psql -X -U "$POSTGRES_USER" -d "$POSTGRES_DB" -c "ALTER EXTENSION timescaledb UPDATE"'
```

On Kubernetes:

```bash
kubectl exec -n ai-agents-observability ai-agents-observability-postgres-0 -- \
  sh -c 'psql -X -U "$POSTGRES_USER" -d "$POSTGRES_DB" -c "ALTER EXTENSION timescaledb UPDATE"'
```

Never move the image to an older version than the extension, or to another PostgreSQL major
(`-pg18`): the server will not open the data.

## Internal registry sync recipe

If org policy requires images to live in your internal registry (Harbor, Artifactory, ECR, GAR, ACR), sync from GHCR on each release:

```bash
#!/bin/bash
# sync-to-internal-registry.sh
TAG=$1
INTERNAL_REGISTRY="harbor.internal.corp.com"
REPO="ai-agents-observability"

for COMPONENT in web ingest github-app mcp migrations-runner; do
  SRC="ghcr.io/yorch/ai-agents-observability/${COMPONENT}:${TAG}"
  DST="${INTERNAL_REGISTRY}/${REPO}/${COMPONENT}:${TAG}"

  # Pull, re-tag, push
  docker pull "${SRC}"
  docker tag "${SRC}" "${DST}"
  docker push "${DST}"

  # Verify signature (if cosign is available)
  cosign verify "${SRC}" \
    --certificate-identity "https://github.com/yorch/ai-agents-observability/.github/workflows/docker.yml@refs/heads/main" \
    --certificate-oidc-issuer "https://token.actions.githubusercontent.com"

  echo "Synced ${COMPONENT}:${TAG}"
done
```

Then point your deployment at the internal registry:

- **Docker Compose**: set `APP_IMAGE_WEB=harbor.internal.corp.com/ai-agents-observability/web:v1.0.0` (etc.) in `.env.production`
- **Helm**: set `image.registry: harbor.internal.corp.com/ai-agents-observability` in `values.yaml`

Note: cosign signatures don't follow images through a re-push. Re-sign in your internal registry, or verify the source image's signature before re-pushing.

## Verifying supply-chain attestations

Every image published to GHCR is signed with cosign (keyless via GitHub OIDC) and has an SBOM (CycloneDX) and a GitHub build-provenance attestation.

### Verify image signature

```bash
cosign verify ghcr.io/yorch/ai-agents-observability/web:v1.0.0 \
  --certificate-identity "https://github.com/yorch/ai-agents-observability/.github/workflows/docker.yml@refs/heads/main" \
  --certificate-oidc-issuer "https://token.actions.githubusercontent.com"
```

### Verify build provenance

```bash
docker login ghcr.io
gh attestation verify \
  oci://ghcr.io/yorch/ai-agents-observability/web:v1.0.0 \
  --repo yorch/ai-agents-observability
```

### Download SBOM

SBOMs are attached to each GitHub Release as `sbom-<component>-<tag>.json` (CycloneDX format). Download with:

```bash
gh release download v1.0.0 --repo yorch/ai-agents-observability --pattern "sbom-*.json"
```

## Files

| File | Purpose |
|---|---|
| `.env.production.example` | Production-only environment template, with `@` tags |
| `scripts/prod-env.py` | Creates, fills and checks the production env file |
| `scripts/env-tool.py` | Vendored workspace tool behind it (do not edit here) |
| `Justfile` | Named local-development and production Compose workflows |
| `docker-compose.prod.yml` | Pre-built image deployment (default) |
| `docker-compose.self-hosted.yml` | Build-from-source overlay |
| `docker-compose.traefik.yml` | Traefik reverse proxy overlay |
| `docker-compose.watchtower.yml` | Auto-update overlay |
| `deploy/helm/ai-agents-observability/` | Helm chart for Kubernetes |
| `scripts/install.sh` | Hook binary install script |
| `scripts/package-web.sh` | Web tarball packaging script |
