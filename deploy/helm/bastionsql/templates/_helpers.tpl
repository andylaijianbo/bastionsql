{{- define "bastionsql.name" -}}
{{- default .Chart.Name .Values.nameOverride | trunc 63 | trimSuffix "-" -}}
{{- end -}}

{{- define "bastionsql.fullname" -}}
{{- if .Values.fullnameOverride -}}
{{- .Values.fullnameOverride | trunc 63 | trimSuffix "-" -}}
{{- else -}}
{{- printf "%s-%s" .Release.Name (include "bastionsql.name" .) | trunc 63 | trimSuffix "-" -}}
{{- end -}}
{{- end -}}

{{- define "bastionsql.labels" -}}
app.kubernetes.io/name: {{ include "bastionsql.name" . }}
app.kubernetes.io/instance: {{ .Release.Name }}
app.kubernetes.io/version: {{ .Chart.AppVersion | quote }}
{{- end -}}


{{/*
bastionsql.env is the environment shared by every BastionSQL container
(all-in-one, control plane and data plane). Role-specific variables such as
BASTION_DATA_PLANE_URL are added by each Deployment.
*/}}
{{- define "bastionsql.env" -}}
- name: BASTION_STORE_DIALECT
  value: {{ .Values.env.storeDialect | quote }}
- name: BASTION_ALLOW_PRIVATE_IP
  value: {{ .Values.env.allowPrivateIp | quote }}
- name: BASTION_TRUST_PROXY
  value: {{ .Values.env.trustProxy | quote }}
{{- if .Values.env.allowedHosts }}
- name: BASTION_ALLOWED_HOSTS
  value: {{ .Values.env.allowedHosts | quote }}
{{- end }}
- name: BASTION_INVOCATION_RETENTION_DAYS
  value: {{ .Values.env.invocationRetentionDays | default "90" | quote }}
{{- if .Values.env.auditCheckpointFile }}
- name: BASTION_AUDIT_CHECKPOINT_FILE
  value: {{ .Values.env.auditCheckpointFile | quote }}
{{- end }}
{{- if .Values.env.auditCheckpointUrl }}
- name: BASTION_AUDIT_CHECKPOINT_URL
  value: {{ .Values.env.auditCheckpointUrl | quote }}
{{- end }}
{{- if .Values.env.auditCheckpointTokenSecretKey }}
- name: BASTION_AUDIT_CHECKPOINT_TOKEN
  valueFrom:
    secretKeyRef:
      name: {{ .Values.env.existingSecret }}
      key: {{ .Values.env.auditCheckpointTokenSecretKey }}
{{- else if .Values.env.auditCheckpointToken }}
- name: BASTION_AUDIT_CHECKPOINT_TOKEN
  value: {{ .Values.env.auditCheckpointToken | quote }}
{{- end }}
{{- if .Values.env.redisSecretKey }}
- name: BASTION_REDIS_URL
  valueFrom:
    secretKeyRef:
      name: {{ .Values.env.existingSecret }}
      key: {{ .Values.env.redisSecretKey }}
{{- else if .Values.env.redisUrl }}
- name: BASTION_REDIS_URL
  value: {{ .Values.env.redisUrl | quote }}
{{- end }}
{{- if eq (toString .Values.env.pythonTransformEnabled) "true" }}
- name: BASTION_PYTHON_TRANSFORM_ENABLED
  value: "true"
{{- end }}
{{- if .Values.env.pythonBin }}
- name: BASTION_PYTHON_BIN
  value: {{ .Values.env.pythonBin | quote }}
{{- end }}
- name: BASTION_PG_URL
  valueFrom:
    secretKeyRef:
      name: {{ .Values.env.existingSecret }}
      key: pg-url
- name: BASTION_MASTER_KEY
  valueFrom:
    secretKeyRef:
      name: {{ .Values.env.existingSecret }}
      key: master-key
- name: BASTION_AUDIT_HMAC_KEY
  valueFrom:
    secretKeyRef:
      name: {{ .Values.env.existingSecret }}
      key: audit-hmac-key
{{- if .Values.tls.enabled }}
- name: BASTION_TLS_CERT_FILE
  value: {{ printf "%s/%s" .Values.tls.mountPath .Values.tls.certKey | quote }}
- name: BASTION_TLS_KEY_FILE
  value: {{ printf "%s/%s" .Values.tls.mountPath .Values.tls.keyKey | quote }}
{{- end }}
{{- if .Values.env.corsOrigins }}
- name: BASTION_CORS_ORIGINS
  value: {{ .Values.env.corsOrigins | quote }}
{{- end }}
{{- if .Values.otlp.endpoint }}
- name: BASTION_OTLP_ENDPOINT
  value: {{ .Values.otlp.endpoint | quote }}
{{- end }}
{{- if .Values.otlp.headersSecretKey }}
- name: BASTION_OTLP_HEADERS
  valueFrom:
    secretKeyRef:
      name: {{ .Values.env.existingSecret }}
      key: {{ .Values.otlp.headersSecretKey }}
{{- end }}
{{- with .Values.extraEnv }}
{{ toYaml . }}
{{- end }}
{{- end -}}

{{/* bastionsql.envFrom renders envFrom sources (Secrets / ConfigMaps) for extra settings. */}}
{{- define "bastionsql.envFrom" -}}
{{- with .Values.envFrom }}
envFrom:
{{- toYaml . | nindent 2 }}
{{- end }}
{{- end -}}


{{/* bastionsql.roles lists the deployed roles: "all", or "control data" with splitPlanes. */}}
{{- define "bastionsql.roles" -}}
{{- if .Values.splitPlanes.enabled -}}control data{{- else -}}all{{- end -}}
{{- end -}}

{{/* bastionsql.roleName is the Deployment/Service name of one role. */}}
{{- define "bastionsql.roleName" -}}
{{- $root := index . 0 -}}{{- $role := index . 1 -}}
{{- if eq $role "all" -}}{{ include "bastionsql.fullname" $root }}{{- else -}}{{ printf "%s-%s" (include "bastionsql.fullname" $root) $role }}{{- end -}}
{{- end -}}
