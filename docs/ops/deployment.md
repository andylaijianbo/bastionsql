# BastionSQL Deployment & Operations Manual

BastionSQL ships as a single zero-CGO static binary (`bastionsql`) embedding the React 19 Workbench, SQL migrations, and ADR-0031 approval policies.

---

## 1. Deployment Artifacts

| Artifact | Purpose | Notes |
|---|---|---|
| Single static binary (`bastionsql`) | All-in-one server, CLI, demo, healthcheck | Zero CGO (`<= 48 MB`), embeds `web/dist` and migrations |
| [deploy/Dockerfile](../deploy/Dockerfile) | Multi-stage multi-arch Distroless image | `ARG TARGETARCH`, nonroot (`65532:65532`), `/data` owned by nonroot |
| [deploy/docker-compose.split.yml](../deploy/docker-compose.split.yml) | Split control/data planes + PostgreSQL 16 | Named `pgdata` volume + `/readyz` healthchecks on both planes |
| [deploy/helm/bastionsql/](../deploy/helm/bastionsql/) | Production Kubernetes Helm chart | Unified or `splitPlanes.enabled=true` with separate `-control` & `-data` Services and restricted `securityContext` |

---

## 2. Core Environment Variables

Required in `server` mode unless running local development (`--allow-private-ip` or `BASTION_ALLOW_EPHEMERAL_KEYS=true`):

| Variable | Description |
|---|---|
| `BASTION_MASTER_KEY` | Master secret (`>= 32` chars) for AES-256-GCM envelope encryption and key derivation |
| `BASTION_AUDIT_HMAC_KEY` | Optional explicit audit HMAC key (derived from `BASTION_MASTER_KEY` if omitted) |
| `BASTION_PARAM_HASH_KEY` | Optional explicit keyset cursor / loop-breaker HMAC key (derived from `BASTION_MASTER_KEY` if omitted) |
| `BASTION_STORE_DIALECT` | `sqlite` (default) or `postgresql` |
| `BASTION_STORE_DSN` | SQLite database path (default `bastionsql-meta.db`) |
| `BASTION_PG_URL` | PostgreSQL 16 DSN (auto-selects `postgresql` dialect) |
| `BASTION_ROLE` | `all`, `control`, or `data` |
| `BASTION_DATA_PLANE_URL` | External Data Plane base URL advertised in OpenAPI specs on Control Plane nodes |
| `BASTION_TRUST_PROXY` | `true` to extract client IPs right-to-left from `X-Forwarded-For` (skipping proxy hop) |
| `BASTION_ALLOWED_HOSTS` | Comma-separated allowlist of permitted upstream/datasource hostnames (supports `*.domain`) |

---

## 3. Starting Control & Data Planes

```bash
# Control Plane
BASTION_ROLE=control \
BASTION_PG_URL="postgres://bastionsql:secret@pg:5432/bastionsql" \
BASTION_MASTER_KEY="replace-with-strong-32-char-master-key" \
BASTION_DATA_PLANE_URL="https://api.example.com" \
  bastionsql server --listen 0.0.0.0:4174 --trust-proxy

# Data Plane
BASTION_ROLE=data \
BASTION_PG_URL="postgres://bastionsql:secret@pg:5432/bastionsql" \
BASTION_MASTER_KEY="replace-with-strong-32-char-master-key" \
  bastionsql server --listen 0.0.0.0:4175 --trust-proxy
```

Helm split-plane deployment:

```bash
helm upgrade --install bastionsql ./deploy/helm/bastionsql \
  --set splitPlanes.enabled=true \
  --set env.dataPlaneUrl="https://data.bastion.example.com" \
  --set env.trustProxy="true"
```

---

## 4. Backup, Restore, Audit & Key Rotation

- **Consistent Online SQLite Backup** (uses `VACUUM INTO` safely while WAL writes are active):
  ```bash
  bastionsql store backup --from /data/bastionsql-meta.db --to /backups/meta-$(date +%F).db
  ```
- **Portable Redacted Snapshot Export / Import**:
  ```bash
  bastionsql snapshot export --out snapshot.json
  bastionsql snapshot import --file snapshot.json
  ```
- **Audit Chain & Envelope Key Rotation**:
  ```bash
  bastionsql audit verify --store-dsn /data/bastionsql-meta.db
  bastionsql key rotate --new-key-id k2 --new-secret "<new-32-char-key>" --old-secret "<old-key>"
  ```
- **CLI Diagnostics**:
  ```bash
  bastionsql doctor
  ```
