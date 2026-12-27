{{/*
Expand the name of the chart.
*/}}
{{- define "chouse-ui.name" -}}
{{- default .Chart.Name .Values.nameOverride | trunc 63 | trimSuffix "-" }}
{{- end }}

{{/*
Create a default fully qualified app name, truncated at 63 chars (DNS limit).
*/}}
{{- define "chouse-ui.fullname" -}}
{{- if .Values.fullnameOverride }}
{{- .Values.fullnameOverride | trunc 63 | trimSuffix "-" }}
{{- else }}
{{- $name := default .Chart.Name .Values.nameOverride }}
{{- if contains $name .Release.Name }}
{{- .Release.Name | trunc 63 | trimSuffix "-" }}
{{- else }}
{{- printf "%s-%s" .Release.Name $name | trunc 63 | trimSuffix "-" }}
{{- end }}
{{- end }}
{{- end }}

{{/*
Chart name and version for the chart label.
*/}}
{{- define "chouse-ui.chart" -}}
{{- printf "%s-%s" .Chart.Name .Chart.Version | replace "+" "_" | trunc 63 | trimSuffix "-" }}
{{- end }}

{{/*
Common labels.
*/}}
{{- define "chouse-ui.labels" -}}
helm.sh/chart: {{ include "chouse-ui.chart" . }}
{{ include "chouse-ui.selectorLabels" . }}
app.kubernetes.io/version: {{ .Values.image.tag | default (printf "v%s" .Chart.AppVersion) | quote }}
app.kubernetes.io/managed-by: {{ .Release.Service }}
{{- with .Values.commonLabels }}
{{ toYaml . }}
{{- end }}
{{- end }}

{{/*
Selector labels (immutable — never add anything that changes across upgrades).
*/}}
{{- define "chouse-ui.selectorLabels" -}}
app.kubernetes.io/name: {{ include "chouse-ui.name" . }}
app.kubernetes.io/instance: {{ .Release.Name }}
{{- end }}

{{/*
ServiceAccount name.
*/}}
{{- define "chouse-ui.serviceAccountName" -}}
{{- if .Values.serviceAccount.create }}
{{- default (include "chouse-ui.fullname" .) .Values.serviceAccount.name }}
{{- else }}
{{- default "default" .Values.serviceAccount.name }}
{{- end }}
{{- end }}

{{/*
Full image reference. The release pipeline tags images v<semver>.
*/}}
{{- define "chouse-ui.image" -}}
{{- printf "%s:%s" .Values.image.repository (.Values.image.tag | default (printf "v%s" .Chart.AppVersion)) }}
{{- end }}

{{/*
Name of the Secret holding JWT_SECRET / RBAC_ENCRYPTION_KEY / RBAC_ENCRYPTION_SALT.
*/}}
{{- define "chouse-ui.secretName" -}}
{{- .Values.secrets.existingSecret | default (printf "%s-secrets" (include "chouse-ui.fullname" .)) }}
{{- end }}

{{/*
Name of the Secret holding the PostgreSQL connection URL, and its key.
*/}}
{{- define "chouse-ui.postgresSecretName" -}}
{{- if .Values.postgresql.enabled }}
{{- printf "%s-postgresql" (include "chouse-ui.fullname" .) }}
{{- else }}
{{- .Values.database.postgres.existingSecret | default (printf "%s-postgres" (include "chouse-ui.fullname" .)) }}
{{- end }}
{{- end }}

{{- define "chouse-ui.postgresSecretKey" -}}
{{- if and .Values.database.postgres.existingSecret (not .Values.postgresql.enabled) }}
{{- .Values.database.postgres.existingSecretKey }}
{{- else }}
{{- "RBAC_POSTGRES_URL" }}
{{- end }}
{{- end }}

{{/*
Where the rendered config.yaml is mounted inside the container.
*/}}
{{- define "chouse-ui.configMountPath" -}}
/etc/chouse
{{- end }}

{{/*
Shared environment for every chouse-ui container (web and dedicated
scheduler). Scheduler enablement is per-workload, so it is NOT set here.
*/}}
{{- define "chouse-ui.env" -}}
- name: NODE_ENV
  value: production
- name: RBAC_DB_TYPE
  value: {{ .Values.database.type | quote }}
{{- if eq .Values.database.type "sqlite" }}
- name: RBAC_SQLITE_PATH
  value: /app/data/rbac.db
{{- else }}
- name: RBAC_POSTGRES_URL
  valueFrom:
    secretKeyRef:
      name: {{ include "chouse-ui.postgresSecretName" . }}
      key: {{ include "chouse-ui.postgresSecretKey" . }}
- name: RBAC_POSTGRES_POOL_SIZE
  value: {{ .Values.database.postgres.poolSize | quote }}
{{- end }}
- name: JWT_SECRET
  valueFrom:
    secretKeyRef:
      name: {{ include "chouse-ui.secretName" . }}
      key: JWT_SECRET
- name: RBAC_ENCRYPTION_KEY
  valueFrom:
    secretKeyRef:
      name: {{ include "chouse-ui.secretName" . }}
      key: RBAC_ENCRYPTION_KEY
- name: RBAC_ENCRYPTION_SALT
  valueFrom:
    secretKeyRef:
      name: {{ include "chouse-ui.secretName" . }}
      key: RBAC_ENCRYPTION_SALT
{{- if or (gt (int .Values.replicaCount) 1) .Values.autoscaling.enabled }}
- name: CHOUSE_HA
  value: "true"
{{- end }}
{{- if .Values.clickhouse.enabled }}
{{/* Pre-fill the connection form with the bundled node. A user-supplied
     config.clickhouse.* still wins — config-file values are injected into the
     environment after these. */}}
- name: CLICKHOUSE_DEFAULT_URL
  value: {{ printf "http://%s-clickhouse:8123" (include "chouse-ui.fullname" .) }}
- name: CLICKHOUSE_DEFAULT_USER
  value: {{ .Values.clickhouse.auth.username | quote }}
{{- end }}
{{- include "chouse-ui.observabilityEnv" . }}
{{- if .Values.config }}
- name: CHOUSE_CONFIG_PATH
  value: {{ include "chouse-ui.configMountPath" . }}/config.yaml
{{- end }}
{{- with .Values.extraEnv }}
{{ toYaml . }}
{{- end }}
{{- end }}

{{/*
Data Observability Platform settings (ADR 0016 §16). Only values the user set
are rendered, so existing installs render exactly as before.
*/}}
{{- define "chouse-ui.observabilityEnv" -}}
{{- with .Values.observability.fleetIntervalSeconds }}
- name: OBSERVE_FLEET_INTERVAL
  value: {{ . | quote }}
{{- end }}
{{- with .Values.observability.retentionDays }}
- name: OBSERVE_RETENTION_DAYS
  value: {{ . | quote }}
{{- end }}
{{- with .Values.observability.maxFingerprints }}
- name: OBSERVE_MAX_FINGERPRINTS
  value: {{ . | quote }}
{{- end }}
{{- with .Values.observability.scratchDatabase }}
- name: OBSERVE_SCRATCH_DATABASE
  value: {{ . | quote }}
{{- end }}
{{- if .Values.observability.upgradeCheckEnabled }}
- name: UPGRADE_CHECK_ENABLED
  value: "true"
{{- end }}
{{- if .Values.audit.logStdout }}
- name: AUDIT_LOG_STDOUT
  value: "true"
{{- end }}
{{- if .Values.audit.logStdoutPii }}
- name: AUDIT_LOG_STDOUT_PII
  value: "true"
{{- end }}
{{- with .Values.remediation.maintenanceWindow }}
- name: REMEDIATION_MAINTENANCE_WINDOW
  value: {{ . | quote }}
{{- end }}
{{- with .Values.remediation.slackChannel }}
- name: REMEDIATION_SLACK_CHANNEL
  value: {{ . | quote }}
{{- end }}
{{- with .Values.publicBaseUrl }}
- name: PUBLIC_BASE_URL
  value: {{ . | quote }}
{{- end }}
{{- if or .Values.slack.existingSecret .Values.slack.signingSecret .Values.slack.botToken }}
{{- $secret := .Values.slack.existingSecret | default (printf "%s-slack" (include "chouse-ui.fullname" .)) }}
{{- if or .Values.slack.existingSecret .Values.slack.signingSecret }}
- name: SLACK_SIGNING_SECRET
  valueFrom:
    secretKeyRef:
      name: {{ $secret }}
      key: SLACK_SIGNING_SECRET
      optional: true
{{- end }}
{{- if or .Values.slack.existingSecret .Values.slack.botToken }}
- name: SLACK_BOT_TOKEN
  valueFrom:
    secretKeyRef:
      name: {{ $secret }}
      key: SLACK_BOT_TOKEN
      optional: true
{{- end }}
{{- end }}
{{- end }}
