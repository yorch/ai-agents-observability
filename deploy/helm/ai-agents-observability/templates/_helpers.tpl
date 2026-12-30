{{/*
Common helpers for the ai-agents-observability chart.
*/}}

{{- define "ai-agents-observability.name" -}}
{{- default .Chart.Name .Values.nameOverride | trunc 63 | trimSuffix "-" -}}
{{- end -}}

{{- define "ai-agents-observability.fullname" -}}
{{- if .Values.fullnameOverride -}}
{{- .Values.fullnameOverride | trunc 63 | trimSuffix "-" -}}
{{- else -}}
{{- $name := default .Chart.Name .Values.nameOverride -}}
{{- if contains $name .Release.Name -}}
{{- .Release.Name | trunc 63 | trimSuffix "-" -}}
{{- else -}}
{{- printf "%s-%s" .Release.Name $name | trunc 63 | trimSuffix "-" -}}
{{- end -}}
{{- end -}}
{{- end -}}

{{- define "ai-agents-observability.chart" -}}
{{- printf "%s-%s" .Chart.Name .Chart.Version | replace "+" "_" | trunc 63 | trimSuffix "-" -}}
{{- end -}}

{{/*
Common labels
*/}}
{{- define "ai-agents-observability.labels" -}}
helm.sh/chart: {{ include "ai-agents-observability.chart" . }}
{{ include "ai-agents-observability.selectorLabels" . }}
{{- if .Chart.AppVersion }}
app.kubernetes.io/version: {{ .Chart.AppVersion | quote }}
{{- end }}
app.kubernetes.io/managed-by: {{ .Release.Service }}
{{- end -}}

{{/*
Selector labels
*/}}
{{- define "ai-agents-observability.selectorLabels" -}}
app.kubernetes.io/name: {{ include "ai-agents-observability.name" . }}
app.kubernetes.io/instance: {{ .Release.Name }}
{{- end -}}

{{/*
Service account name
*/}}
{{- define "ai-agents-observability.serviceAccountName" -}}
{{- if .Values.serviceAccount.create -}}
{{- default (include "ai-agents-observability.fullname" .) .Values.serviceAccount.name -}}
{{- else -}}
{{- default "default" .Values.serviceAccount.name -}}
{{- end -}}
{{- end -}}

{{/*
Resolve the image reference for a service.
Usage: {{ include "ai-agents-observability.image" (list . .Values.web.image) }}
*/}}
{{- define "ai-agents-observability.image" -}}
{{- $root := index . 0 -}}
{{- $svc := index . 1 -}}
{{- $registry := $root.Values.image.registry -}}
{{- $repository := $svc.repository -}}
{{- $tag := $svc.tag | default $root.Chart.AppVersion -}}
{{- printf "%s/%s:%s" $registry $repository $tag -}}
{{- end -}}

{{/*
Resolve pull policy for a service — falls back to global.
*/}}
{{- define "ai-agents-observability.pullPolicy" -}}
{{- $root := index . 0 -}}
{{- $svc := index . 1 -}}
{{- $svc.pullPolicy | default $root.Values.image.pullPolicy -}}
{{- end -}}

{{/*
Resolve the DATABASE_URL: external if set, otherwise bundled TimescaleDB. The
credentials are URL-encoded: a password with @ : / ? # would otherwise move the
host. (urlquery writes a space as "+", which a URL's userinfo reads literally.)
Not used when externalDatabase.existingSecret is set; see databaseUrlEnv.
*/}}
{{- define "ai-agents-observability.databaseUrl" -}}
{{- if .Values.externalDatabase.url -}}
{{- .Values.externalDatabase.url -}}
{{- else -}}
{{- $user := .Values.timescaledb.auth.username | urlquery | replace "+" "%20" -}}
{{- $password := .Values.timescaledb.auth.password | urlquery | replace "+" "%20" -}}
{{- printf "postgresql://%s:%s@%s-postgres:5432/%s" $user $password (include "ai-agents-observability.fullname" .) .Values.timescaledb.auth.database -}}
{{- end -}}
{{- end -}}

{{/*
Does the application use the database this chart runs? It decides when the
migrations hook can run on install (templates/migrations.yaml).
*/}}
{{- define "ai-agents-observability.usesBundledDatabase" -}}
{{- if and .Values.timescaledb.enabled (not .Values.externalDatabase.url) (not .Values.externalDatabase.existingSecret) -}}true{{- end -}}
{{- end -}}

{{/*
Name of the Secret the chart always renders for the backend credentials it was
given as values (templates/backend-secret.yaml). Separate from
secrets.secretName, which the operator may own (secrets.useExistingSecret).
*/}}
{{- define "ai-agents-observability.backendSecretName" -}}
{{- printf "%s-backend" (include "ai-agents-observability.fullname" .) -}}
{{- end -}}

{{/*
The shared env entries below exist once so that no service can drift from the
others. Credentials always come from a Secret, never from a literal value.
*/}}
{{- define "ai-agents-observability.databaseUrlEnv" -}}
- name: DATABASE_URL
  valueFrom:
    secretKeyRef:
      {{- if .Values.externalDatabase.existingSecret }}
      name: {{ .Values.externalDatabase.existingSecret }}
      key: {{ .Values.externalDatabase.existingSecretKey }}
      {{- else }}
      name: {{ include "ai-agents-observability.backendSecretName" . }}
      key: DATABASE_URL
      {{- end }}
{{- end -}}

{{- define "ai-agents-observability.s3Env" -}}
{{- $secret := include "ai-agents-observability.backendSecretName" . -}}
{{- if and .Values.externalS3.endpoint .Values.externalS3.existingSecret -}}
{{- $secret = .Values.externalS3.existingSecret -}}
{{- end -}}
- name: S3_ENDPOINT
  value: {{ include "ai-agents-observability.s3Endpoint" . | quote }}
- name: S3_BUCKET
  value: {{ include "ai-agents-observability.s3Bucket" . | quote }}
- name: S3_REGION
  value: {{ include "ai-agents-observability.s3Region" . | quote }}
- name: S3_FORCE_PATH_STYLE
  value: {{ include "ai-agents-observability.s3ForcePathStyle" . | quote }}
- name: S3_ACCESS_KEY_ID
  valueFrom:
    secretKeyRef:
      name: {{ $secret }}
      key: S3_ACCESS_KEY_ID
- name: S3_SECRET_ACCESS_KEY
  valueFrom:
    secretKeyRef:
      name: {{ $secret }}
      key: S3_SECRET_ACCESS_KEY
{{- end -}}

{{/*
One env entry read from the application Secret (secrets.secretName).
Usage: {{ include "ai-agents-observability.secretEnv" (list . "KEY") }}, with a
third argument "optional" when the service starts without it.
*/}}
{{- define "ai-agents-observability.secretEnv" -}}
{{- $root := index . 0 -}}
- name: {{ index . 1 }}
  valueFrom:
    secretKeyRef:
      name: {{ $root.Values.secrets.secretName }}
      key: {{ index . 1 }}
      {{- if gt (len .) 2 }}
      optional: true
      {{- end }}
{{- end -}}

{{/*
Roll the pods when a chart-rendered Secret changes: env from a secretKeyRef is
only read at container start, and changing it does not change the pod spec.
*/}}
{{- define "ai-agents-observability.secretChecksums" -}}
checksum/secret: {{ include (print .Template.BasePath "/secret.yaml") . | sha256sum }}
checksum/backend-secret: {{ include (print .Template.BasePath "/backend-secret.yaml") . | sha256sum }}
{{- end -}}

{{/*
Is the GitHub App service on? Unset means "when its credentials were given as
values", so a default install does not run a pod that cannot start. With
secrets.useExistingSecret the chart cannot see the Secret: set it explicitly.
*/}}
{{- define "ai-agents-observability.githubAppEnabled" -}}
{{- if kindIs "invalid" .Values.githubApp.enabled -}}
{{- if .Values.secrets.githubAppId -}}true{{- end -}}
{{- else if .Values.githubApp.enabled -}}true{{- end -}}
{{- end -}}

{{/*
Fail early on values that no longer mean anything. The bundled MinIO was
replaced by Garage (objectStore.*); a silently ignored minio.* block would
leave an install running with defaults the operator never chose.
*/}}
{{- define "ai-agents-observability.validate" -}}
{{- if hasKey .Values "minio" -}}
{{- fail "The minio.* values were removed: the bundled object store is now Garage under objectStore.* (set objectStore.enabled=false instead of minio.enabled=false). Existing MinIO data must be copied first; see docs/deploy/migrate-from-minio.md." -}}
{{- end -}}
{{- if and (not .Values.objectStore.enabled) (not .Values.externalS3.endpoint) -}}
{{- fail "objectStore.enabled=false requires externalS3.endpoint (and its credentials); otherwise ingest and web point at an object store that does not exist." -}}
{{- end -}}
{{- if and (not .Values.timescaledb.enabled) (not .Values.externalDatabase.url) (not .Values.externalDatabase.existingSecret) -}}
{{- fail "timescaledb.enabled=false requires externalDatabase.url or externalDatabase.existingSecret; otherwise every service points at a database that does not exist." -}}
{{- end -}}
{{- if and (include "ai-agents-observability.githubAppEnabled" .) (not .Values.secrets.useExistingSecret) -}}
{{- if not (and .Values.secrets.githubAppId .Values.secrets.githubAppPrivateKey .Values.secrets.githubAppWebhookSecret) -}}
{{- fail "The github-app service is enabled but cannot start without secrets.githubAppId, secrets.githubAppPrivateKey and secrets.githubAppWebhookSecret. Set all three, or set githubApp.enabled=false if you do not use the GitHub App." -}}
{{- end -}}
{{- end -}}
{{- /* The shipped credentials of the bundled stores are public: they are in this
       chart's values.yaml. The compose path refuses these same values (@reject in
       .env.production.example); the chart accepted them, so an install whose values
       file set only the application secrets ran Postgres as postgres/postgres and the
       transcript store on a published key, reachable by any pod in the cluster.
       New installs only: an existing release cannot be made to fail its next upgrade,
       and neither store takes a changed credential in place (see values.yaml). */ -}}
{{- if and .Release.IsInstall (not .Values.allowInsecureDefaultCredentials) -}}
{{- if and .Values.timescaledb.enabled (eq (toString .Values.timescaledb.auth.password) "postgres") -}}
{{- fail "timescaledb.auth.password is still the chart default (\"postgres\"). Set your own before installing: it cannot be changed in place afterwards. For a throwaway cluster, set allowInsecureDefaultCredentials=true." -}}
{{- end -}}
{{- if and .Values.objectStore.enabled (not .Values.externalS3.endpoint) (eq (toString .Values.objectStore.auth.secretAccessKey) "devsecretkey-change-me") -}}
{{- fail "objectStore.auth.secretAccessKey is still the chart default. Set your own (16+ characters) before installing: Garage crash-loops on a secret changed after first boot. For a throwaway cluster, set allowInsecureDefaultCredentials=true." -}}
{{- end -}}
{{- end -}}
{{- if and .Values.objectStore.enabled (not .Values.externalS3.endpoint) -}}
{{- if lt (len .Values.objectStore.auth.secretAccessKey) 16 -}}
{{- fail "objectStore.auth.secretAccessKey must be at least 16 characters (Garage refuses to start otherwise)." -}}
{{- end -}}
{{- /* Data-loss guard for upgrades from the MinIO chart. An install that kept
       the default values has no minio.* key to trip the check above, so the
       upgrade would delete the MinIO StatefulSet, start an EMPTY Garage, and
       leave every stored transcript in the orphaned PVC while /readyz is green.
       The PVC's presence is the signal. (lookup is empty under `helm template`,
       so this only fires against a live cluster, which is where it matters.) */ -}}
{{- $legacyPvc := printf "data-%s-minio-0" (include "ai-agents-observability.fullname" .) -}}
{{- if and (lookup "v1" "PersistentVolumeClaim" .Release.Namespace $legacyPvc) (not .Values.objectStore.legacyMinioPvcAcknowledged) -}}
{{- fail (printf "Found the PVC %s from the bundled MinIO this chart used to run. Upgrading would start an EMPTY Garage store while the database still references the transcripts in that PVC. Follow docs/deploy/migrate-from-minio.md, which has you set objectStore.legacyMinioPvcAcknowledged=true for the upgrade and then copy the data." $legacyPvc) -}}
{{- end -}}
{{- end -}}
{{- end -}}

{{/*
Resolve S3 settings: external if set, otherwise the bundled Garage store.
*/}}
{{- define "ai-agents-observability.s3Endpoint" -}}
{{- if .Values.externalS3.endpoint -}}
{{- .Values.externalS3.endpoint -}}
{{- else -}}
{{- printf "http://%s-object-store:9000" (include "ai-agents-observability.fullname" .) -}}
{{- end -}}
{{- end -}}

{{- define "ai-agents-observability.s3AccessKey" -}}
{{- if .Values.externalS3.endpoint -}}
{{- .Values.externalS3.accessKeyId -}}
{{- else -}}
{{- .Values.objectStore.auth.accessKeyId -}}
{{- end -}}
{{- end -}}

{{- define "ai-agents-observability.s3SecretKey" -}}
{{- if .Values.externalS3.endpoint -}}
{{- .Values.externalS3.secretAccessKey -}}
{{- else -}}
{{- .Values.objectStore.auth.secretAccessKey -}}
{{- end -}}
{{- end -}}

{{- define "ai-agents-observability.s3Bucket" -}}
{{- if .Values.externalS3.endpoint -}}
{{- .Values.externalS3.bucket -}}
{{- else -}}
{{- .Values.objectStore.bucket -}}
{{- end -}}
{{- end -}}

{{- define "ai-agents-observability.s3Region" -}}
{{- if .Values.externalS3.endpoint -}}
{{- .Values.externalS3.region -}}
{{- else -}}
{{- "us-east-1" -}}
{{- end -}}
{{- end -}}

{{- define "ai-agents-observability.s3ForcePathStyle" -}}
{{- if .Values.externalS3.endpoint -}}
{{- .Values.externalS3.forcePathStyle -}}
{{- else -}}
{{- "true" -}}
{{- end -}}
{{- end -}}

{{/*
In-cluster URL of the ingest service.
*/}}
{{- define "ai-agents-observability.ingestUrl" -}}
{{- printf "http://%s-ingest:%v" (include "ai-agents-observability.fullname" .) .Values.ingest.port -}}
{{- end -}}
