# Release process

This project uses a two-phase release process. The key invariant: **nothing reaches a registry without human approval of the version number.**

## Breaking releases that need operator action

Some `feat!:` releases require self-hosters to do something before the new version starts. They are linked from the README so they are found before the upgrade, not after:

- Bundled MinIO replaced by Garage: [migrate-from-minio.md](./migrate-from-minio.md). Call this out at the top of the GitHub Release notes for that version.

- Releases that add the MCP server's tables (`20261128000000_mcp_oauth` and later): stop or scale to zero `web`, `ingest` and `mcp` before the migrations runner, because that first migration has no `lock_timeout` and waits behind writers; recover a failed run (`P3009`) with `prisma migrate resolve --rolled-back <dir>` and re-run (a directory is not atomic, but every statement is idempotent). Migrations from `20261130000000_oauth_fk_indexes` on carry a session-level `lock_timeout`. New required env: `MCP_HMAC_KEY` (now written by `gen:keys`) and `TRUSTED_PROXY_COUNT`; `MCP_BIND` defaults to `127.0.0.1`. Full steps: [mcp.md](./mcp.md#upgrading-an-existing-install). Call this out at the top of that version's release notes.

- Releases after v3.3.0 (sign-in changes). Copy these into that version's release notes:
  - **Clear email addresses that users typed in themselves.** Profile email can no longer be edited, but addresses claimed before the upgrade stay claimed, and sessions shared with them go to whoever claimed them. After the upgrade, run `bun run scripts/clear-self-set-emails.ts` and then the same with `--apply`: [runbook](../runbooks/self-set-emails.md).
  - **Set `APP_BASE_URL` on web if it is served over plain HTTP behind a proxy that rewrites `Host`.** Otherwise sign-in and sign-out answer 403, and web logs `auth.origin_mismatch`. HTTPS deployments are not affected.
  - **`aiot login` now sends the machine's hostname**, which its owner sees beside the token. Older CLIs keep working; their tokens show as "Unnamed machine".
  - **`create-password-user.ts` refuses addresses that the sign-in form refuses**, and can name the first org admin (`--role org-admin`).
- Releases after v3.3.0 (deployment changes). Copy or link these too: [the upgrade checklist](./README.md#upgrading-from-330-or-earlier), for Compose and [Helm](./kubernetes.md#from-a-chart-up-to-330).

## How it works

```text
Push to main (feat/fix/perf/refactor)
        ↓
release.yml: prepare-release job
  → scripts/prepare-release.sh analyzes conventional commits since last tag
  → determines next version (semver: breaking → major, feat → minor, fix → patch)
  → updates root + release-managed workspace package.json versions and bun.lock,
    the image pins in .env.production.example, and the Helm chart's
    version + appVersion
  → generates CHANGELOG.md entry
  → opens/updates "chore: release vX.Y.Z" PR
        ↓
Reviewer checks version number + changelog (last cheap checkpoint)
        ↓
Merge the release PR
        ↓
release.yml: publish-release job
  → re-runs all four quality gates (check, typecheck, build, test)
  → creates vX.Y.Z tag pinned to the merge commit
  → creates a draft GitHub Release with changelog notes
  → explicitly dispatches docker.yml, build-binaries.yml, build-hook.yml, and
    helm-chart.yml at the version tag and waits for all four workflows
  → verifies every expected release asset
  → publishes the release only when it is complete
```

## Versioning

Versions follow [semver](https://semver.org/), derived from [conventional commits](https://conventionalcommits.org/):

| Commit type | Bump | Example |
|---|---|---|
| `feat!:` or `BREAKING CHANGE` | major | `feat(deploy)!: redesign Helm chart` |
| `feat:` | minor | `feat(ingest): add cost reconciliation` |
| `fix:`, `perf:`, `refactor:` | patch | `fix(hook): capture real tool durations` |
| `docs:`, `chore:`, `test:`, `ci:`, `fix(release):`, `fix(ci):` | none | `chore(tasks): close Phase 14` |

## Day-to-day

1. **Write conventional commits** — `feat:`, `fix:`, `refactor:`, etc. with optional scope.
2. **Push to main** — the `prepare-release` job opens a `chore: release vX.Y.Z` PR automatically.
3. **Review the PR** — check the synchronized versions in the root and every release-managed workspace `package.json`, the matching `bun.lock` update, the `APP_IMAGE_*` pins in `.env.production.example`, the chart's `version`/`appVersion`, and the changelog entries in `CHANGELOG.md`. Workspaces with `"release": false` are deployed independently and excluded from version synchronization.
4. **Merge the PR** — this triggers `publish-release`, which verifies every package version, image pin and chart version matches the tag, runs quality gates, creates the tag and draft release, dispatches all artifact workflows, verifies their assets, and publishes the completed release.

## What gets published

On each release, `release.yml` explicitly dispatches four workflow definitions from `main`, passing the immutable `release_tag`, and waits for them to attach artifacts to the draft GitHub Release. Each workflow checks out and packages source from that tag:

| Workflow | Artifacts | Checksum file |
|---|---|---|
| `docker.yml` | OCI image tarballs, SBOMs | `SHA256SUMS-images` |
| `build-binaries.yml` | Server binaries (4 platforms), web tarball | `SHA256SUMS-binaries` |
| `build-hook.yml` | Hook binaries (4 platforms) | `SHA256SUMS-hook`, signed (`SHA256SUMS-hook.sigstore.json`) |
| `helm-chart.yml` | Helm chart `.tgz` (also pushed to GHCR as an OCI artifact) | `SHA256SUMS-helm` |

The Helm chart is pushed to `oci://ghcr.io/yorch/ai-agents-observability/charts/ai-agents-observability` at the release version (chart `version` and `appVersion` are stamped from the tag, so `appVersion` is also the default image tag), then signed and attested like the images. GHCR creates the package private; make it public once if consumers should pull it without credentials.

Docker images are also pushed to GHCR (`ghcr.io/yorch/ai-agents-observability/<component>:<tag>`), signed with cosign, and given GitHub build-provenance attestations.

## Idempotence and failure handling

- **Re-running `prepare-release`** is safe — it updates the existing release PR if one is already open.
- **Re-running a completed automatic `publish-release`** is a no-op when the release is already published.
- **A manual repair deliberately rebuilds** — it moves the selected release back to draft, rebuilds and verifies every artifact without moving the tag, then republishes it without changing which release is marked latest.
- **An artifact failure leaves a draft** — the release stays hidden until every workflow succeeds and every expected asset is present.
- **Artifact workflows do not edit release notes** — `release.yml` exclusively owns the changelog-based release body.
- **A failed publish (quality gate failure) does not create the tag.** The next `prepare-release` run reads the current version from `package.json` (not from the last git tag), so it correctly bumps from the unpublished version rather than re-generating it. The changelog range starts from the `chore: release vX.Y.Z` merge commit, so commits already in the failed release's changelog are not duplicated. The failed version's CHANGELOG entry remains as a historical record; the version is simply skipped (no tag, no GitHub Release).

## Repair an incomplete release

Use the manual workflow input when a tag and release already exist but artifacts are incomplete:

```bash
gh workflow run release.yml --ref main \
  -f tag=v1.1.0 \
  -f update_floating_tags=true
```

Set `update_floating_tags=true` only when repairing the current latest release; it updates the `1`, `1.0`, and `latest` image tags and marks the GitHub Release latest. Omit it when repairing an older release.

The repair run validates the existing tag and its synchronized package versions, moves the release back to draft, rebuilds and verifies every artifact at that tag, then republishes it. It never moves or recreates the tag.

## Files

| File | Purpose |
|---|---|
| `.github/workflows/release.yml` | The two-phase release workflow |
| `scripts/prepare-release.sh` | Conventional commits → version + changelog |
| `scripts/release-version.ts` | Set and validate synchronized package versions, `.env.production.example` image pins and `Chart.yaml` |
| `CHANGELOG.md` | Generated changelog (one entry per release) |
