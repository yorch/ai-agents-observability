# Kubernetes deployment

Deploy ai-agents-observability on Kubernetes using the Helm chart.

## When to use this path

- Your org standardizes on Kubernetes and cannot run Docker Compose in production.
- You need integration with K8s-native supply-chain tooling (Sigstore policy controller, OPA/Gatekeeper, External Secrets Operator).
- You want managed database/storage via K8s operators or cloud services.

## Prerequisites

- Kubernetes 1.28+
- Helm 3.12+
- A namespace for the deployment
- (Optional) An ingress controller (nginx-ingress, Traefik, etc.)
- (Optional) A storage class for persistent volumes

## Quick start (bundled everything)

```bash
# Clone and checkout a tagged release
git clone https://github.com/yorch/ai-agents-observability.git
cd ai-agents-observability
git checkout v1.0.0

# Create namespace
kubectl create namespace ai-agents-observability

# Generate JWT keys
bun run gen:keys   # writes to .env; copy the values into your values.yaml

# Create your values file
cp deploy/helm/ai-agents-observability/values.yaml my-values.yaml
# Edit my-values.yaml: set secrets.jwtPrivateKey, secrets.jwtPublicKey,
# secrets.githubOAuthClientId, secrets.githubOAuthClientSecret, etc.
# Also set timescaledb.auth.password and objectStore.auth.secretAccessKey: a new
# install refuses the values shipped in the chart (they are public).

# Install
helm install ai-agents-observability deploy/helm/ai-agents-observability/ \
  -n ai-agents-observability \
  -f my-values.yaml
```

The chart deploys:
- TimescaleDB StatefulSet (or uses your external DB)
- Garage object-store StatefulSet (or uses your external S3); it creates the bucket itself
- Migrations Job (Helm hook: after install for the bundled database, before install for an external one, and before every upgrade)
- Web Deployment + Service
- Ingest Deployment + Service
- GitHub App Deployment + Service (only when `secrets.githubAppId` is set, or with `githubApp.enabled: true`)

## Install from the published OCI chart

Each release publishes the chart to GHCR, so you can install without cloning the repo:

```bash
helm install ai-agents-observability \
  oci://ghcr.io/yorch/ai-agents-observability/charts/ai-agents-observability \
  --version 2.5.1 \
  -n ai-agents-observability -f my-values.yaml
```

The chart `version` equals the release version, and `appVersion` (the default image tag) is stamped to match it. Verify the signature with `cosign verify` as described in [verifying-artifacts.md](./verifying-artifacts.md).

## Using an internal registry

For governance-compliant deployments, push images to your internal registry and point the chart at it:

```yaml
# my-values.yaml
image:
  registry: harbor.internal.corp.com/ai-agents-observability
  pullPolicy: Always
  pullSecrets:
    - name: my-registry-pull-secret
```

See [docs/deploy/README.md](./README.md) for how to get images into your internal registry (build from source, registry sync, or air-gapped import).

## Using external database and S3

For production, prefer managed backends:

```yaml
# my-values.yaml
timescaledb:
  enabled: false

externalDatabase:
  url: postgresql://user:pass@managed-postgres.internal:5432/ai_agents_observability

objectStore:
  enabled: false

externalS3:
  endpoint: https://s3.us-east-1.amazonaws.com
  accessKeyId: AKIA...
  secretAccessKey: ...
  bucket: my-org-transcripts
  region: us-east-1
  forcePathStyle: false
```

To keep these credentials out of the values, name Secrets you manage instead:

```yaml
externalDatabase:
  existingSecret: my-database      # holds the whole connection string
  existingSecretKey: DATABASE_URL  # the default key
externalS3:
  endpoint: https://s3.us-east-1.amazonaws.com
  existingSecret: my-s3            # keys S3_ACCESS_KEY_ID and S3_SECRET_ACCESS_KEY
```

Credentials given as values are stored in the Secret `<fullname>-backend`; pod specs only refer to it. A database password may contain any character: the chart encodes it into the URL.

When `timescaledb.enabled` is false, the chart skips the TimescaleDB StatefulSet and uses `externalDatabase.url` for all services. Same for the bundled object store: set `objectStore.enabled=false` and `externalS3.*`. The former `minio.*` values were removed and setting them fails the render; see [migrate-from-minio.md](./migrate-from-minio.md).

## Ingress

Enable ingress for the web UI, for ingest (developer machines post telemetry to it) and, optionally, for the GitHub App webhook receiver:

```yaml
ingress:
  enabled: true
  className: nginx  # or traefik, etc.
  annotations:
    cert-manager.io/cluster-issuer: letsencrypt-prod
  hosts:
    - host: observability.example.com
      paths:
        - path: /
          pathType: Prefix
  tls:
    - secretName: observability-tls
      hosts:
        - observability.example.com

ingestIngress:
  enabled: true
  className: nginx
  annotations:
    # One upload request is up to 16 MB; nginx-ingress allows 1 MB by default.
    nginx.ingress.kubernetes.io/proxy-body-size: 20m
  hosts:
    - host: ingest.example.com
      paths:
        - path: /health
          pathType: Exact
        - path: /v1/events
          pathType: Exact
        - path: /v1/transcripts
          pathType: Prefix

githubAppIngress:
  enabled: true
  className: nginx
  hosts:
    - host: github-webhook.example.com
      paths:
        - path: /webhooks/github
          pathType: Exact
        - path: /health
          pathType: Exact
```

Keep the paths of the last two an allowlist, as in the chart's defaults: `/` would also publish their ungated `/metrics`. Set `web.env.APP_BASE_URL` to the public web origin; OAuth login needs it.

## Secrets management

For production, don't put secrets in `values.yaml`. Use External Secrets Operator or sealed-secrets:

```yaml
# my-values.yaml
secrets:
  useExistingSecret: true
  secretName: my-external-secret
```

Create the secret via External Secrets Operator pointing at Vault, AWS Secrets Manager, etc. The chart reads the application secrets from the named Kubernetes Secret; `values.yaml` lists its keys. The database and object-store credentials have their own Secrets, see [above](#using-external-database-and-s3).

The chart cannot see what an existing Secret holds, so set `githubApp.enabled` to `true` or `false` yourself: unset means off.

## Air-gapped Kubernetes

1. Load images onto all cluster nodes (or a local registry):
   ```bash
   # On each node (or use a local registry):
   docker load -i web-v1.0.0.tar
   docker load -i ingest-v1.0.0.tar
   docker load -i github-app-v1.0.0.tar
   docker load -i mcp-v1.0.0.tar
   docker load -i migrations-runner-v1.0.0.tar
   ```

2. Set `pullPolicy: IfNotPresent` and point at the loaded image names:
   ```yaml
   image:
     registry: ghcr.io/yorch/ai-agents-observability  # matches the loaded image names
     pullPolicy: IfNotPresent
   ```

3. Install the chart — no outbound image pulls happen.

## Disabling the GitHub App service

If you don't use PR enrichment:

```yaml
githubApp:
  enabled: false
```

The chart skips the Deployment, Service, and Ingress for the GitHub App.

## Manual migration management

If you prefer to run migrations outside Helm:

```yaml
migrations:
  enabled: false
```

Then run the migrations image yourself before each upgrade, with the image tag of the release you are moving to (`<fullname>-backend` is the chart's Secret; use your own with `externalDatabase.existingSecret`):

```bash
kubectl apply -n ai-agents-observability -f - <<'YAML'
apiVersion: batch/v1
kind: Job
metadata:
  name: manual-migrations
spec:
  backoffLimit: 0
  ttlSecondsAfterFinished: 3600
  template:
    spec:
      restartPolicy: Never
      containers:
        - name: migrations
          image: ghcr.io/yorch/ai-agents-observability/migrations-runner:<version>
          env:
            - name: DATABASE_URL
              valueFrom:
                secretKeyRef:
                  name: ai-agents-observability-backend
                  key: DATABASE_URL
YAML
kubectl wait -n ai-agents-observability --for=condition=complete --timeout=10m job/manual-migrations
```

On a first install, run it after `helm install`: ingest and the web app only work once it has finished.

## Upgrading

```bash
# Update your values if needed, then:
helm upgrade ai-agents-observability deploy/helm/ai-agents-observability/ \
  -n ai-agents-observability \
  -f my-values.yaml
```

The migration Job runs as a pre-upgrade hook. If it fails, Helm marks the upgrade failed and leaves the running pods on the old version. Read the log, fix the cause and upgrade again:

```bash
kubectl logs job/ai-agents-observability-migrations -n ai-agents-observability
```

`helm rollback` returns the workloads to the previous release; it does not undo migrations.

### From a chart up to 3.3.0

Follow [the upgrade checklist](./README.md#upgrading-from-330-or-earlier): it says what to back up, what to run afterwards and what people will notice. What changes in the chart:

- The database and object-store credentials move to the Secret `<fullname>-backend`, so the bundled Postgres pod restarts once. Data stays in its volume.
- `githubApp.enabled` is no longer on by default. It is on when `secrets.githubAppId` is set. With `secrets.useExistingSecret`, set it to `true` to keep the service. `true` without the three `secrets.githubApp*` values now fails the render instead of starting a pod that crashes.
- `ADMIN_SECRET` is read from the application Secret, including an existing one that has that key.
- The bundled TimescaleDB image is pinned. After the upgrade, [update the extension](./README.md#upgrading-timescaledb).

## Verification

```bash
# Check all pods are running
kubectl get pods -n ai-agents-observability

# Check web health
kubectl exec -n ai-agents-observability deploy/ai-agents-observability-web -- \
  wget -qO- http://localhost:3000/health

# Port-forward to access the UI
kubectl port-forward -n ai-agents-observability svc/ai-agents-observability-web 3000:3000
```

## First user and first admin

A new install has no accounts. This creates one and makes it an org admin; it asks for a password
of at least 12 characters, twice. Use the image tag of your release. `<fullname>-backend` is the chart's Secret (use your own with an
existing Secret or an external database):

```bash
NS=ai-agents-observability
DATABASE_URL=$(kubectl get secret -n "$NS" ai-agents-observability-backend \
  -o jsonpath='{.data.DATABASE_URL}' | base64 -d)
kubectl run create-user -n "$NS" --rm -it --restart=Never \
  --image=ghcr.io/yorch/ai-agents-observability/migrations-runner:<tag> \
  --env="DATABASE_URL=$DATABASE_URL" -- \
  bun run create-password-user.ts --email you@example.com --role org-admin
```

The temporary pod, which holds the database URL in its spec, is deleted when the command ends.
More options are in [README.md](./README.md#first-user-and-first-admin). Sign-in works over HTTPS
or through `kubectl port-forward` on `localhost`, not over plain HTTP:
[HTTPS is required](./README.md#https-is-required).

## Production considerations

- **TimescaleDB**: the bundled StatefulSet is a starting point. For production, use a managed Postgres with TimescaleDB extension, or the [CloudNativePG operator](https://cloudnative-pg.io/) with the TimescaleDB extension. The bundled StatefulSet has no HA, no automated backups, and no WAL archiving.
- **Object store**: same — the bundled Garage StatefulSet is single-node with no redundancy. For production, use external S3. The bundled store accepts but ignores SSE headers (see SECURITY.md).
- **Resource limits**: the defaults in `values.yaml` are conservative. Adjust based on your load.
- **Replicas**: `web` and `ingest` can be scaled horizontally (they're stateless). `github-app` can too. TimescaleDB and the object store are single-replica by default.
- **Backups**: PVC snapshots for TimescaleDB and object-store data (snapshot Garage while it is quiescent; its metadata is sqlite). Configure according to your cluster's backup strategy (Velero, etc.).
