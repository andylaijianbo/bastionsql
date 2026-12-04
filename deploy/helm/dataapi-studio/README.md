# dataapi-studio Helm chart

A minimal, production-shaped chart for the DataAPI Studio server: stateless
instances in front of a shared PostgreSQL Store.

> **Rendered, not installed.** `helm lint` and `helm template` run against this
> chart in `tests/deploy/helm-render.test.js`, using the pinned Helm release
> fetched by `tools/helm/install.js` (checksum-verified, never committed). The
> rendered `studio-server.yaml` is fed to the server's own configuration loader,
> and the invariants (read-only root filesystem, non-root, the real probe paths,
> no rendered secret, both `fail` guards) are asserted on the rendered
> manifests. `tests/deploy/helm-chart.test.js` additionally checks the sources
> without needing the binary.
>
> **Not** run: `helm install` / `helm upgrade` against a cluster. Treat the first
> real release in a clean environment as part of the deployment gate.

## Install

```bash
# 1. The server's own credentials. The chart never renders a Secret.
kubectl -n dataapi create secret generic dataapi-studio-secrets \
  --from-literal=DATAAPI_SECRET_KEY="$(openssl rand -base64 48)" \
  --from-literal=DATAAPI_PARAM_HASH_KEY="$(openssl rand -base64 48)" \
  --from-literal=DATAAPI_STORE_PG_URL="postgresql://dataapi:PASSWORD@postgres.dataapi:5432/dataapi"

# 2. The TLS certificate the server presents. The chart mounts this Secret at
#    /etc/dataapi/tls; `tls.enabled: true` is the default.
kubectl -n dataapi create secret tls dataapi-studio-tls \
  --cert=server.crt --key=server.key

# 3. The release.
helm install studio ./deploy/helm/dataapi-studio -n dataapi \
  --set image.repository=registry.internal/dataapi-studio \
  --set image.tag=1.0.0 \
  --set config.allowedHosts[0]=studio.internal.example
```

### TLS terminated by a proxy instead

Server TLS is the default. A deployment that terminates TLS at an ingress or
service mesh can use the proxy mode instead, but must name the peers it trusts:

```bash
helm install studio ./deploy/helm/dataapi-studio -n dataapi \
  --set tls.enabled=false \
  --set config.listen.allowInsecureHttp=true \
  --set config.behindTls=true \
  --set config.trustProxy=true \
  --set 'config.trustedProxies[0]=10.42.0.0/16'
```

All four settings are required. The chart refuses to render when the proxy
opt-in is incomplete, and the server accepts a session cookie over plaintext
only when the immediate peer is in `trustedProxies` and asserts
`X-Forwarded-Proto: https`. A caller outside that set reaches the listener but
cannot use a cookie session.

This chart does **not** deploy PostgreSQL. PostgreSQL is the production Store
(ADR-0026): point `store` at the cluster's own instance. `store.type: sqlite` is
the single-instance pilot fallback, and the chart refuses to render it with
`replicaCount > 1`.

## Render it locally

```bash
node tools/helm/install.js          # once; checksum-verified, stays in tools/helm/bin
node --test tests/deploy/helm-render.test.js
```

Or by hand, with the same binary the tests use:

```bash
tools/helm/bin/helm lint deploy/helm/dataapi-studio
tools/helm/bin/helm template studio deploy/helm/dataapi-studio \
  --set image.repository=registry.internal/dataapi-studio \
  --set image.tag=1.0.0 \
  --set 'config.allowedHosts[0]=studio.internal.example'
```

The ConfigMap's `studio-server.yaml` is the file the process validates at
startup, so a rendered file that the loader rejects fails in the test rather
than in a crash-looping pod.

## What the values map to

| value | becomes |
|---|---|
| `store.*` | the `store:` section of the mounted `studio-server.yaml` |
| `tls.enabled` + `tls.existingSecret` | mounts the TLS Secret and renders `listen.tls`; probes and the ServiceMonitor use HTTPS |
| `config.*` | the rest of `studio-server.yaml`, verbatim (the real schema in `src/server/config.js`) |
| `secrets.existingSecret` + the three `*Key` names | the `DATAAPI_SECRET_KEY`, `DATAAPI_PARAM_HASH_KEY` and `DATAAPI_STORE_PG_URL` environment variables, by `secretKeyRef` |
| `bootstrapAdminId` | `DATAAPI_BOOTSTRAP_ADMIN` |
| `secrets.metricsTokenKey` | `DATAAPI_METRICS_TOKEN`, and the ServiceMonitor's bearer token |

Everything the server refuses at startup is refused here too: the chart renders
the configuration file the process actually validates, so a typo is a render or
a crash-loop, never an ignored key.

## Key rotation (optional)

The chart injects exactly the three credentials it names, by `secretKeyRef`. A
deployment that also runs a versioned key ring (ADR-0034) supplies the material
itself:

* `source: env` — add one `secretKeyRef` per key version to `extraEnv`, e.g.
  `DATAAPI_MASTER_KEY_V1` / `DATAAPI_MASTER_KEY_V2`, and name those variables in
  `config.secrets.keyRing.keys`.
* `source: file` — mount the JSON document and name its absolute path in
  `config.secrets.keyRing.file`. This chart has no volume support today, so that
  mount is added by the operator (or by a later chart revision); the reference
  configuration in `deploy/studio-server.example.yaml` shows the shape.
* A KMS/Vault source is an interface this build does not ship: `source: external`
  (or any unregistered name) fails at startup, by design.

Which source is active is reported without material at `GET /manage/keys`.

## Safety rails

The chart fails to render rather than emit an unadministrable or unsafe release:

1. No transport confidentiality. The server must either terminate TLS (the
   chart-managed Secret by default, or `config.listen.tls`) or the operator must
   explicitly opt in to a trusted TLS-terminating proxy with all three of
   `config.listen.allowInsecureHttp`, `config.behindTls` and a non-empty
   `config.trustedProxies`. A plaintext listener is never a silent default, and
   `behindTls` alone is not enough.
2. `config.localAccounts.emergencyAdminOnly: true` with a `bootstrapAdminId`
   that is not listed in `config.localAccounts.emergencyAdminIds`. That
   combination leaves the first administrator unable to hold any credential, so
   nobody could administer the release. It is the default posture, and the
   default values satisfy it (`bootstrapAdminId: admin` is in the list).
3. `store.type: sqlite` with `replicaCount > 1` — two writers over one file.

## Scaling

Instances are stateless: rate limits, sessions and the scheduled jobs coordinate
through PostgreSQL (ADR-0027), so raising `replicaCount` distributes the serving
path and elects one job runner. Raise `store.max` with the replica count; each
instance holds its own pool.

## Metrics and alerts

`/metrics` is Prometheus text exposition and requires `DATAAPI_METRICS_TOKEN`
when one is configured. Set `serviceMonitor.enabled: true` with the Prometheus
Operator installed. The scrape scheme follows the listener, so the default
server-TLS configuration is scraped over HTTPS; unless Prometheus already trusts
the certificate's issuer, set `serviceMonitor.tlsConfig` (for a self-signed pilot
certificate, `tlsConfig: { insecureSkipVerify: true }`; otherwise point `ca` at
the issuing CA). The metric families the serving path actually records are
described in `docs/ops/alert-rules-example.yml`; every label is a bounded
enumeration, so no API id, consumer id, binding id or token can become a label.
