set shell := ["bash", "-eu", "-o", "pipefail", "-c"]

prod_env := env_var_or_default("ENV_FILE", ".env.production")

default:
    @just --list

# Create the local development env file without overwriting an existing one.
dev-init:
    @if [[ -e .env ]]; then echo ".env already exists"; else cp .env.example .env && echo "Created .env from .env.example"; fi

# Generate local development JWT signing keys.
dev-keys:
    @test -f .env || { echo "Missing .env; run 'just dev-init' first" >&2; exit 1; }
    bun run gen:keys

# Validate the local infrastructure Compose model.
dev-infra-config:
    @test -f .env || { echo "Missing .env; run 'just dev-init' first" >&2; exit 1; }
    docker compose --env-file .env -f docker-compose.infra.yml config --quiet

# Start only local backing services for native app development.
dev-infra-up:
    @test -f .env || { echo "Missing .env; run 'just dev-init' first" >&2; exit 1; }
    @./scripts/check-object-store.sh .env
    docker compose --env-file .env -f docker-compose.infra.yml up -d

# Stop local backing services while preserving data.
dev-infra-down:
    docker compose --env-file .env -f docker-compose.infra.yml down

# Follow local backing-service logs.
dev-infra-logs:
    docker compose --env-file .env -f docker-compose.infra.yml logs -f

# Show local backing-service status.
dev-infra-ps:
    docker compose --env-file .env -f docker-compose.infra.yml ps

# Validate the fully Dockerized development Compose model.
dev-config:
    @test -f .env || { echo "Missing .env; run 'just dev-init' first" >&2; exit 1; }
    docker compose --env-file .env -f docker-compose.infra.yml -f docker-compose.app.yml config --quiet

# Start the fully Dockerized development stack.
dev-up:
    @test -f .env || { echo "Missing .env; run 'just dev-init' first" >&2; exit 1; }
    @./scripts/check-object-store.sh .env
    docker compose --env-file .env -f docker-compose.infra.yml -f docker-compose.app.yml up -d --build

# Start Dockerized development with the GitHub App profile.
dev-pr-loop-up:
    @test -f .env || { echo "Missing .env; run 'just dev-init' first" >&2; exit 1; }
    @./scripts/check-object-store.sh .env
    docker compose --env-file .env -f docker-compose.infra.yml -f docker-compose.app.yml --profile pr-loop up -d --build

# Run the MCP server natively with hot reload (needs dev-infra-up and the MCP_*
# keys in .env; `just dev-keys` generates the MCP keypair).
dev-mcp:
    @test -f .env || { echo "Missing .env; run 'just dev-init' first" >&2; exit 1; }
    bun run --cwd apps/mcp dev

# Stop the fully Dockerized development stack while preserving data.
dev-down:
    docker compose --env-file .env -f docker-compose.infra.yml -f docker-compose.app.yml down

# Follow fully Dockerized development logs.
dev-logs:
    docker compose --env-file .env -f docker-compose.infra.yml -f docker-compose.app.yml logs -f

# Create the production env file (no clobber) and generate its tagged secrets.
prod-init:
    python3 scripts/prod-env.py init --env "{{ prod_env }}"

# Fill empty tagged secrets and the Ed25519/HMAC keys in ENV_FILE (never overwrites).
prod-keys:
    @test -f "{{ prod_env }}" || { echo "Missing {{ prod_env }}; run 'just prod-init' first" >&2; exit 1; }
    python3 scripts/prod-env.py keys --env "{{ prod_env }}"
    bun run gen:keys -- --env-file="{{ prod_env }}"

# Rotate one tagged secret (variables tagged @norotate are refused).
prod-rotate name:
    @test -f "{{ prod_env }}" || { echo "Missing {{ prod_env }}; run 'just prod-init' first" >&2; exit 1; }
    python3 scripts/prod-env.py rotate "{{ name }}" --env "{{ prod_env }}"

# Validate the env file, the object-store preflight and the Compose model.
prod-check:
    @test -f "{{ prod_env }}" || { echo "Missing {{ prod_env }}; run 'just prod-init' first" >&2; exit 1; }
    python3 scripts/prod-env.py check --env "{{ prod_env }}"
    @./scripts/check-object-store.sh "{{ prod_env }}"
    APP_ENV_FILE="{{ prod_env }}" docker compose --env-file "{{ prod_env }}" -f docker-compose.infra.yml -f docker-compose.prod.yml config --quiet

# Validate the pre-built-image production Compose model.
prod-config:
    @test -f "{{ prod_env }}" || { echo "Missing {{ prod_env }}; run 'just prod-init' first" >&2; exit 1; }
    APP_ENV_FILE="{{ prod_env }}" docker compose --env-file "{{ prod_env }}" -f docker-compose.infra.yml -f docker-compose.prod.yml config --quiet

# Pull production application images.
prod-pull:
    @test -f "{{ prod_env }}" || { echo "Missing {{ prod_env }}; run 'just prod-init' first" >&2; exit 1; }
    APP_ENV_FILE="{{ prod_env }}" docker compose --env-file "{{ prod_env }}" -f docker-compose.infra.yml -f docker-compose.prod.yml pull

# Start production from pre-built images.
prod-up: prod-check
    APP_ENV_FILE="{{ prod_env }}" docker compose --env-file "{{ prod_env }}" -f docker-compose.infra.yml -f docker-compose.prod.yml up -d --remove-orphans

# Start production by building application images from source.
prod-source-up: prod-check
    APP_ENV_FILE="{{ prod_env }}" docker compose --env-file "{{ prod_env }}" -f docker-compose.infra.yml -f docker-compose.prod.yml -f docker-compose.self-hosted.yml up -d --build --remove-orphans

# Start pre-built production images behind an existing Traefik instance.
prod-traefik-up: prod-check
    APP_ENV_FILE="{{ prod_env }}" docker compose --env-file "{{ prod_env }}" -f docker-compose.infra.yml -f docker-compose.prod.yml -f docker-compose.traefik.yml up -d --remove-orphans

# Start source-built production behind an existing Traefik instance.
prod-source-traefik-up: prod-check
    APP_ENV_FILE="{{ prod_env }}" docker compose --env-file "{{ prod_env }}" -f docker-compose.infra.yml -f docker-compose.prod.yml -f docker-compose.self-hosted.yml -f docker-compose.traefik.yml up -d --build --remove-orphans

# Start production with automatic application-image updates.
prod-watchtower-up: prod-check
    APP_ENV_FILE="{{ prod_env }}" docker compose --env-file "{{ prod_env }}" -f docker-compose.infra.yml -f docker-compose.prod.yml -f docker-compose.watchtower.yml up -d --remove-orphans

# Start production behind Traefik with automatic application-image updates.
prod-full-up: prod-check
    APP_ENV_FILE="{{ prod_env }}" docker compose --env-file "{{ prod_env }}" -f docker-compose.infra.yml -f docker-compose.prod.yml -f docker-compose.traefik.yml -f docker-compose.watchtower.yml up -d --remove-orphans

# Create or update an email/password user, or set an org role. The stack must be running.
# After `prod-source-up` or `prod-source-traefik-up`, use `prod-source-user`.
# Example: just prod-user --email you@example.com --role org-admin
[positional-arguments]
prod-user *args:
    @APP_ENV_FILE="{{ prod_env }}" docker compose --env-file "{{ prod_env }}" -f docker-compose.infra.yml -f docker-compose.prod.yml run --rm --no-deps migrations bun run create-password-user.ts "$@"

# The same as prod-user, with the images built from source.
[positional-arguments]
prod-source-user *args:
    @APP_ENV_FILE="{{ prod_env }}" docker compose --env-file "{{ prod_env }}" -f docker-compose.infra.yml -f docker-compose.prod.yml -f docker-compose.self-hosted.yml run --rm --no-deps migrations bun run create-password-user.ts "$@"

# Stop production while preserving data.
prod-down:
    APP_ENV_FILE="{{ prod_env }}" docker compose --env-file "{{ prod_env }}" -f docker-compose.infra.yml -f docker-compose.prod.yml down --remove-orphans

# Show production service status.
prod-ps:
    APP_ENV_FILE="{{ prod_env }}" docker compose --env-file "{{ prod_env }}" -f docker-compose.infra.yml -f docker-compose.prod.yml ps

# Follow production logs.
prod-logs:
    APP_ENV_FILE="{{ prod_env }}" docker compose --env-file "{{ prod_env }}" -f docker-compose.infra.yml -f docker-compose.prod.yml logs -f

# Copy an existing MinIO object store (./data/minio) into the bundled Garage store.
# Stop the stack first. Never modifies ./data/minio. See docs/deploy/migrate-from-minio.md.
migrate-object-store env_file=".env":
    ./scripts/migrate-minio-to-garage.sh "{{ env_file }}"
