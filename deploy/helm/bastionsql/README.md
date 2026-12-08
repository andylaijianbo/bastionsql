# BastionSQL Helm chart

Deploys the BastionSQL single binary in unified mode (`--role=all`) or as split
control/data planes sharing one PostgreSQL 16 store. The chart does not deploy
a database; point `env.existingSecret` at a PostgreSQL URL managed by your
platform.

## Prerequisites

- Kubernetes 1.27+
- Helm 3.14+ (`helm` on `PATH`)
- A built and pushed image from `deploy/Dockerfile`
- PostgreSQL 16 reachable from the cluster

## Secret

Create one Secret holding the connection URL and keys. The chart references
the Secret by name and never renders its values:

```bash
kubectl -n bastionsql create secret generic bastionsql-secrets \
  --from-literal=pg-url="postgres://bastionsql:${PG_PASSWORD}@postgres:5432/bastionsql?sslmode=require" \
  --from-literal=master-key="$(openssl rand -hex 32)" \
  --from-literal=audit-hmac-key="$(openssl rand -hex 32)"
```

`master-key` is mandatory. `audit-hmac-key` and `BASTION_PARAM_HASH_KEY` are
derived from the master key when omitted.

## Install

```bash
helm install bastionsql ./deploy/helm/bastionsql -n bastionsql --create-namespace \
  --set image.repository=registry.example.com/bastionsql \
  --set image.tag=1.0.0 \
  --set env.allowedHosts="bastionsql.internal"
```

Split planes:

```bash
helm install bastionsql ./deploy/helm/bastionsql -n bastionsql --create-namespace \
  --set splitPlanes.enabled=true \
  --set env.dataPlaneUrl="http://bastionsql-data:4174"
```

## TLS

Create a TLS Secret and enable the mount:

```bash
kubectl -n bastionsql create secret tls bastionsql-tls --cert=server.crt --key=server.key
helm upgrade bastionsql ./deploy/helm/bastionsql -n bastionsql --set tls.enabled=true
```

The chart sets `BASTION_TLS_CERT_FILE` / `BASTION_TLS_KEY_FILE` and switches
probes to HTTPS. Terminating TLS at an ingress is also supported: leave
`tls.enabled=false`, set `env.trustProxy=true`, and configure an upstream
allowlist in `env.allowedHosts`.

## Validate without a cluster

```bash
helm lint ./deploy/helm/bastionsql
helm template bastionsql ./deploy/helm/bastionsql -n bastionsql \
  --set image.repository=registry.example.com/bastionsql \
  --set image.tag=1.0.0 | kubectl apply --dry-run=client -f -
```
