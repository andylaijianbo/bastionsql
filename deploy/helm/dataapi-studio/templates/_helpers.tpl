{{/* Common naming and label helpers. */}}

{{- define "dataapi-studio.name" -}}
{{- default .Chart.Name .Values.nameOverride | trunc 63 | trimSuffix "-" -}}
{{- end -}}

{{- define "dataapi-studio.fullname" -}}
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

{{- define "dataapi-studio.chart" -}}
{{- printf "%s-%s" .Chart.Name .Chart.Version | replace "+" "_" | trunc 63 | trimSuffix "-" -}}
{{- end -}}

{{- define "dataapi-studio.serviceAccountName" -}}
{{- if .Values.serviceAccount.create -}}
{{- default (include "dataapi-studio.fullname" .) .Values.serviceAccount.name -}}
{{- else -}}
{{- default "default" .Values.serviceAccount.name -}}
{{- end -}}
{{- end -}}

{{/* Labels the Deployment selector must not include the version: a selector is
     immutable, so a chart upgrade would otherwise be rejected. */}}
{{- define "dataapi-studio.selectorLabels" -}}
app.kubernetes.io/name: {{ include "dataapi-studio.name" . }}
app.kubernetes.io/instance: {{ .Release.Name }}
{{- end -}}

{{- define "dataapi-studio.labels" -}}
{{ include "dataapi-studio.selectorLabels" . }}
app.kubernetes.io/version: {{ .Chart.AppVersion | quote }}
app.kubernetes.io/component: server
app.kubernetes.io/managed-by: {{ .Release.Service }}
helm.sh/chart: {{ include "dataapi-studio.chart" . }}
{{- end -}}

{{/* Probes and the ServiceMonitor must speak the same protocol the process
     serves. Server TLS (chart-managed or operator-supplied) selects HTTPS. */}}
{{- define "dataapi-studio.probeScheme" -}}
{{- $listen := .Values.config.listen | default dict -}}
{{- if or .Values.tls.enabled (and (hasKey $listen "tls") $listen.tls) -}}HTTPS{{- else -}}HTTP{{- end -}}
{{- end -}}

{{/*
The studio-server.yaml body. It is built from the real config schema, so the
rendered file is exactly what `dataapi server start --config` validates at
startup: the store section is assembled here (from `store`), and everything else
comes from `config` verbatim.
*/}}
{{- define "dataapi-studio.config" -}}
{{- $role := default "all" .Values.config.role -}}
{{- if not (has $role (list "all" "control" "data")) -}}
{{- fail (printf "values are unsatisfiable: unknown role %q; use 'all', 'control' or 'data'." $role) -}}
{{- end -}}
{{- $store := deepCopy .Values.store -}}
{{- if not (has $store.type (list "postgres" "sqlite" "memory")) -}}
{{- fail (printf "values are unsatisfiable: unknown store.type %q; use 'postgres', 'sqlite' or 'memory'." $store.type) -}}
{{- end -}}
{{- if and .Values.splitPlanes .Values.splitPlanes.enabled (ne $store.type "postgres") -}}
{{- fail (printf "values are unsatisfiable: splitPlanes requires store.type 'postgres' for shared coordination, got %q." $store.type) -}}
{{- end -}}
{{/* A file-backed or in-memory store is a single-instance fallback: two
     replicas would be two writers over one file (ADR-0026) or two independent
     in-memory databases. */}}
{{- if and (ne $store.type "postgres") (gt (int .Values.replicaCount) 1) -}}
{{- fail (printf "values are unsatisfiable: store.type %q is a single-instance fallback but replicaCount is %d. Use store.type 'postgres', or set replicaCount to 1." $store.type (int .Values.replicaCount)) -}}
{{- end -}}
{{/* The Service port and the port the process listens on are one value: a
     divergence makes the probes and the Service address a port nothing serves.
     `config.listen.port` is derived from `service.port`, and naming a different
     value is refused rather than silently ignored. */}}
{{- $listen := deepCopy (.Values.config.listen | default dict) -}}
{{- if and (hasKey $listen "port") (ne (int $listen.port) (int .Values.service.port)) -}}
{{- fail (printf "values are unsatisfiable: config.listen.port is %d but service.port is %d. Set service.port only; the configuration's listen.port is derived from it." (int $listen.port) (int .Values.service.port)) -}}
{{- end -}}
{{- $_ := set $listen "port" (int .Values.service.port) -}}
{{/* Transport security is an explicit choice, never a default. Server TLS can
     come from the chart-managed Secret (`tls.enabled`) or from operator-named
     file paths (`config.listen.tls`). The other supported mode is a TLS
     terminating proxy: plaintext between the proxy and this process is allowed
     only with all three of allowInsecureHttp, behindTls and a non-empty
     trustedProxies list. Anything else fails to render rather than crash-loops
     or, worse, serves credentials in cleartext. */}}
{{- $tls := .Values.tls | default dict -}}
{{- $configuredTls := and (hasKey $listen "tls") $listen.tls -}}
{{- if and $tls.enabled $configuredTls -}}
{{- fail "values are unsatisfiable: both tls.enabled and config.listen.tls are set. The chart-managed TLS Secret and explicit certificate paths are two sources for one listener; choose one." -}}
{{- end -}}
{{- if $tls.enabled -}}
{{- if not $tls.existingSecret -}}
{{- fail "values are unsatisfiable: tls.enabled is true but tls.existingSecret is empty. Create the TLS Secret and name it here, set tls.enabled to false and configure config.listen.tls, or opt in to a trusted TLS-terminating proxy." -}}
{{- end -}}
{{- $mountPath := trimSuffix "/" (default "/etc/dataapi/tls" $tls.mountPath) -}}
{{- $certPath := printf "%s/%s" $mountPath (default "tls.crt" $tls.certKey) -}}
{{- $keyPath := printf "%s/%s" $mountPath (default "tls.key" $tls.keyKey) -}}
{{- $_ := set $listen "tls" (dict "cert" $certPath "key" $keyPath) -}}
{{- end -}}
{{- $serverTls := or $tls.enabled $configuredTls -}}
{{- $trustedProxies := .Values.config.trustedProxies | default (list) -}}
{{- $proxyMode := and $listen.allowInsecureHttp .Values.config.behindTls (gt (len $trustedProxies) 0) -}}
{{- if and $serverTls $listen.allowInsecureHttp -}}
{{- fail "values are unsatisfiable: config.listen.allowInsecureHttp is true while TLS is configured for this listener. Choose server TLS or a trusted TLS-terminating proxy, not both." -}}
{{- end -}}
{{- if not (or $serverTls $proxyMode) -}}
{{- fail "values are unsatisfiable: no TLS termination is configured. Enable the chart's TLS Secret (tls.enabled), set config.listen.tls, or opt in explicitly to a trusted TLS-terminating proxy with config.listen.allowInsecureHttp=true, config.behindTls=true and at least one config.trustedProxies entry." -}}
{{- end -}}
{{- $local := .Values.config.localAccounts | default dict -}}
{{- if and $local.enabled $local.emergencyAdminOnly -}}
{{- if not (has .Values.bootstrapAdminId ($local.emergencyAdminIds | default (list))) -}}
{{- fail (printf "values are unsatisfiable: config.localAccounts.emergencyAdminOnly is true but bootstrapAdminId %q is not in emergencyAdminIds %v — the bootstrap administrator could not hold a credential, so the release would be unadministrable. Add it to the list, or set emergencyAdminOnly to false." .Values.bootstrapAdminId $local.emergencyAdminIds) -}}
{{- end -}}
{{- end -}}
{{/* Only the keys that apply to the selected store type are rendered: the
     server rejects a key that does not apply (for example a pool budget for
     store.type 'memory'), so rendering the union would make the chart produce a
     configuration its own binary refuses. */}}
{{- $storeBody := dict "type" "memory" -}}
{{- if eq $store.type "postgres" -}}
{{- $storeBody = dict "type" "postgres" "urlEnv" $store.urlEnv "schema" $store.schema "max" $store.max "connectTimeoutMs" $store.connectTimeoutMs "queryTimeoutMs" $store.queryTimeoutMs -}}
{{- else if eq $store.type "sqlite" -}}
{{- $storeBody = dict "type" "sqlite" "path" $store.sqlitePath -}}
{{- end -}}
{{- $config := deepCopy .Values.config -}}
{{- $_ := set $config "role" $role -}}
{{- $_ := set $config "listen" $listen -}}
{{- $_ := set $config "store" $storeBody -}}
{{/* The Deployment injects the secret values under the names configured here.
     Without this block the process would read the schema defaults while the
     environment carried the chart's renamed variables. */}}
{{- $secrets := deepCopy ($config.secrets | default dict) -}}
{{- $_ := set $secrets "secretKeyEnv" .Values.secrets.secretKeyKey -}}
{{- $_ := set $secrets "paramHashKeyEnv" .Values.secrets.paramHashKeyKey -}}
{{- $_ := set $config "secrets" $secrets -}}
{{- toYaml $config -}}
{{- end -}}

{{- define "dataapi-studio.configWithRole" -}}
{{- $root := .root -}}
{{- $role := default "all" .role -}}
{{- $port := int (default $root.Values.service.port .port) -}}
{{- if not (has $role (list "all" "control" "data")) -}}
{{- fail (printf "values are unsatisfiable: unknown role %q; use 'all', 'control' or 'data'." $role) -}}
{{- end -}}
{{- $cfg := include "dataapi-studio.config" $root | fromYaml -}}
{{- $_ := set $cfg "role" $role -}}
{{- $_ := set $cfg.listen "port" $port -}}
{{- toYaml $cfg -}}
{{- end -}}
