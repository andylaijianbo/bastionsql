# BastionSQL Deployment & Operations Manual

BastionSQL ships as a single zero-CGO static binary (`bastionsql`) embedding the React 19 Workbench, SQL migrations, and ADR-0031 approval policies.

---

## 1. Deployment Artifacts

| Artifact | Purpose | Notes |
|---|---|---|
| Single static binary (`bastionsql`) | All-in-one server, CLI, demo, healthcheck | Zero CGO (`<= 48 MB`), embeds `web/dist` and migrations |
| [deploy/Dockerfile](../../deploy/Dockerfile) | Multi-stage multi-arch Distroless image | `ARG TARGETARCH`, nonroot (`65532:65532`), `/data` owned by nonroot |
| [deploy/docker-compose.split.yml](../../deploy/docker-compose.split.yml) | Split control/data planes + PostgreSQL 16 | Named `pgdata` volume, `/readyz` healthchecks on both planes, required `POSTGRES_PASSWORD` / `BASTION_MASTER_KEY` / `BASTION_AUDIT_HMAC_KEY` / `BASTION_PARAM_HASH_KEY`; ports published on `127.0.0.1` only |
| [deploy/helm/bastionsql/](../../deploy/helm/bastionsql/) | Production Kubernetes Helm chart | Unified or `splitPlanes.enabled=true` with separate `-control` & `-data` Services and restricted `securityContext` |

---

## 2. Core Environment Variables

Required in every mode unless local development explicitly sets `BASTION_ALLOW_EPHEMERAL_KEYS=true` (`BASTION_ALLOW_PRIVATE_IP` does **not** waive the master-key requirement; `bastionsql demo` opts in automatically):

| Variable | Description |
|---|---|
| `BASTION_MODE` | Runtime mode label (default `server`); does not waive the `BASTION_MASTER_KEY` requirement |
| `BASTION_LISTEN_ADDR` | HTTP listen address (default `127.0.0.1:4174`) |
| `BASTION_MASTER_KEY` | Master secret (`>= 32` chars) for AES-256-GCM envelope encryption and key derivation. Required in every mode unless `BASTION_ALLOW_EPHEMERAL_KEYS=true`; keep it stable across restarts so stored credentials stay decryptable and audit/HMAC continuity holds |
| `BASTION_MASTER_KEY_ID` | Key identifier recorded with ciphertext (default `k1`) |
| `BASTION_PREVIOUS_MASTER_KEY` / `BASTION_PREVIOUS_KEY_ID` | Retired key retained during rotation so old ciphertext stays readable and OAuth access tokens signed before rotation stay valid |
| `BASTION_SECRET_KEY` | Legacy alias for `BASTION_MASTER_KEY` and `BASTION_AUDIT_HMAC_KEY`; prefer the explicit names |
| `BASTION_AUDIT_HMAC_KEY` | Optional explicit audit HMAC key (derived from `BASTION_MASTER_KEY` if omitted) |
| `BASTION_PARAM_HASH_KEY` | Optional explicit keyset cursor / loop-breaker HMAC key (derived from `BASTION_MASTER_KEY` if omitted) |
| `BASTION_STORE_DIALECT` | `sqlite` (default) or `postgresql` |
| `BASTION_STORE_DSN` | SQLite database path (default `bastionsql-meta.db`) |
| `BASTION_PG_URL` | PostgreSQL 16 DSN (auto-selects `postgresql` dialect) |
| `BASTION_PG_SCHEMA` | PostgreSQL schema for metadata tables (default `public`) |
| `BASTION_ROLE` | `all`, `control`, or `data` |
| `BASTION_DATA_PLANE_URL` | External Data Plane base URL advertised in OpenAPI specs on Control Plane nodes |
| `BASTION_CONTROL_PLANE_URL` | Public Control Plane base URL advertised by the Data Plane OAuth protected-resource metadata in split deployments |
| `BASTION_TRUST_PROXY` | `true` to extract client IPs right-to-left from `X-Forwarded-For` (skipping proxy hop) |
| `BASTION_ALLOWED_HOSTS` | Comma-separated allowlist of permitted upstream/datasource hostnames (supports `*.domain`) |
| `BASTION_ALLOW_PRIVATE_IP` | `true` permits private/loopback upstream addresses (development only); does **not** affect the master-key requirement |
| `BASTION_ALLOW_EPHEMERAL_KEYS` | `true` explicitly opts into a random per-process key when no master key is configured (insecure development/demo only; after a restart stored credentials cannot be decrypted and audit/HMAC continuity breaks) |
| `BASTION_ALLOW_SELF_APPROVAL` | `true` lets an author approve their own candidate (development only) |
| `BASTION_BOOTSTRAP_ADMIN_USERNAME` | Account ID for the one-time first administrator (default `admin`; lowercase slug) |
| `BASTION_BOOTSTRAP_ADMIN_NAME` | Display name for the bootstrap administrator (default `Platform Administrator`) |
| `BASTION_BOOTSTRAP_ADMIN_PASSWORD` | One-time password for the bootstrap administrator (minimum 12 characters); used only when the account table is empty |
| `BASTION_APPROVAL_POLICY_FILE` | Path to an approval-policy YAML overriding built-in policy |
| `BASTION_ADR_DIR` | Directory containing ADR Markdown embedded into approval-policy responses |
| `BASTION_INVOCATION_RETENTION_DAYS` | Invocation history retention in days (default `90`; `0` disables the purge) |
| `BASTION_AUDIT_CHECKPOINT_FILE` | When set, the chain tip is written to this path daily for off-host anchoring |
| `BASTION_AUDIT_CHECKPOINT_URL` | Optional HTTP endpoint that receives the daily checkpoint JSON (POST, 2xx expected) |
| `BASTION_AUDIT_CHECKPOINT_TOKEN` | Bearer token sent to the checkpoint endpoint (`Authorization: Bearer …`) |
| `BASTION_REDIS_URL` | Optional `redis://` / `rediss://` URL; switches rate limiting to Redis |
| `BASTION_PYTHON_TRANSFORM_ENABLED` | `true` to register the `python-transform` executor (off by default) |
| `BASTION_PYTHON_BIN` | Interpreter used by the local subprocess sandbox (`python3` by default; used only when `BASTION_PYTHON_ALLOW_LOCAL=true`) |
| `BASTION_PYTHON_SIDECAR_URL` | Base URL of the isolated Python sidecar worker (`deploy/python-sidecar`); preferred way to run `python-transform` in production |
| `BASTION_PYTHON_SIDECAR_TOKEN` | Optional bearer token sent to the Python sidecar (`Authorization: Bearer …`) |
| `BASTION_PYTHON_ALLOW_LOCAL` | `true` to permit the in-container Python subprocess fallback when `BASTION_PYTHON_SIDECAR_URL` is unset (off by default; fails closed) |
| `BASTION_OIDC_JWKS_URL` | JWKS endpoint used to validate OIDC tokens |
| `BASTION_OIDC_ISSUER` | Expected OIDC issuer |
| `BASTION_OIDC_AUDIENCE` | Expected OIDC audience |
| `BASTION_OIDC_DEPT_CLAIM` | Claim mapped to the account department (default `department`) |
| `BASTION_OIDC_REGION_CLAIM` | Claim mapped to the account region (default `region`) |
| `BASTION_OIDC_CLIENT_ID` / `BASTION_OIDC_CLIENT_SECRET` | OIDC browser login client credentials; setting the client ID enables the SSO button and `/auth/oidc/*` endpoints |
| `BASTION_OIDC_AUTH_URL` / `BASTION_OIDC_TOKEN_URL` | Optional explicit authorization and token endpoints (discovered from `BASTION_OIDC_ISSUER` when omitted) |
| `BASTION_OIDC_REDIRECT_URL` | Public callback URL registered with the IdP (defaults to `<public origin>/auth/oidc/callback`) |
| `BASTION_OIDC_SCOPES` | Space-separated scopes requested at login (default `openid profile email`) |
| `BASTION_OIDC_GROUP_CLAIM` | ID-token claim holding group names (default `groups`) |
| `BASTION_OIDC_GROUP_ROLE_MAP` | JSON object mapping IdP group names to platform roles, e.g. `{"data-platform":"author","ops":"admin"}` |
| `BASTION_SCIM_TOKEN` | Bearer token enabling SCIM 2.0 directory sync under `/scim/v2/*` (unset disables all SCIM routes with 404) |
| `BASTION_SCIM_GROUP_ROLE_MAP` | JSON object mapping SCIM group names or external IDs to platform roles (falls back to `BASTION_OIDC_GROUP_ROLE_MAP` when empty) |
| `BASTION_KEY_PROVIDER` | Data-key provider: `env` (default, uses `BASTION_MASTER_KEY`), `vault` (Transit) or `aws-kms` |
| `BASTION_VAULT_ADDR` / `BASTION_VAULT_TOKEN` | Vault address and token used to decrypt the data key at startup |
| `BASTION_VAULT_TRANSIT_KEY` / `BASTION_VAULT_CIPHERTEXT` | Transit key name and wrapped active data key (`vault:vN:...`) |
| `BASTION_VAULT_PREVIOUS_CIPHERTEXT` | Optional previous wrapped data key kept readable during rotation |
| `BASTION_VAULT_NAMESPACE` / `BASTION_VAULT_CACERT` | Optional Vault Enterprise namespace and custom CA bundle |
| `BASTION_AWS_REGION` / `BASTION_AWS_KMS_CIPHERTEXT` | AWS region and base64 KMS ciphertext for the active data key |
| `BASTION_AWS_KMS_KEY_ID` / `BASTION_AWS_KMS_ENDPOINT` | AWS KMS key identifier metadata and optional endpoint override (LocalStack/tests) |
| `BASTION_AWS_KMS_PREVIOUS_CIPHERTEXT` | Optional previous KMS ciphertext; pair with `BASTION_PREVIOUS_KEY_ID` during rotation |
| `BASTION_AWS_ACCESS_KEY_ID` / `BASTION_AWS_SECRET_ACCESS_KEY` / `BASTION_AWS_SESSION_TOKEN` | Explicit AWS credentials; when omitted the EC2 instance role is used (`AWS_EC2_METADATA_DISABLED=true` fails closed) |
| `BASTION_PUBLIC_BASE_URL` | Public Workbench origin used in notification links |
| `BASTION_SMTP_ADDR` / `BASTION_SMTP_FROM` | SMTP server (`host:port`) and sender address; enables email notifications when both are set |
| `BASTION_SMTP_USERNAME` / `BASTION_SMTP_PASSWORD` | Optional SMTP AUTH credentials (STARTTLS is used when advertised) |
| `BASTION_NOTIFY_EMAILS` | Comma-separated email recipients for event notifications |
| `BASTION_NOTIFY_EVENTS` | Comma-separated event patterns for email notifications (default `candidate.*,access_request.*,grant.expiring,write_ticket.*,rate_limit.*`) |
| `BASTION_OTLP_ENDPOINT` | OTLP/HTTP endpoint for trace spans |
| `BASTION_OTLP_HEADERS` | Extra OTLP export headers, `key=value` pairs separated by commas with URL-encoded values (for example `Authorization=Bearer%20<token>`). Falls back to `OTEL_EXPORTER_OTLP_HEADERS`. Keep it in a Secret. |
| `BASTION_CORS_ORIGINS` | Comma-separated allowed CORS origins for the Control Plane |
| `BASTION_TLS_CERT_FILE` / `BASTION_TLS_KEY_FILE` | Serve HTTPS directly with a TLS 1.2 minimum |

### First administrator on an empty database

An empty store has no accounts, so nobody can sign in. Start the server once
with a bootstrap password; it creates a single `platform-admin` account only if
the account table is empty, then ignores the variable on every later start:

```bash
BASTION_MASTER_KEY="replace-with-strong-32-char-master-key" \
BASTION_BOOTSTRAP_ADMIN_USERNAME="admin" \
BASTION_BOOTSTRAP_ADMIN_NAME="Platform Administrator" \
BASTION_BOOTSTRAP_ADMIN_PASSWORD="replace-with-at-least-12-chars" \
  bastionsql server
```

Sign in at `/` with that account, create the real operators and roles, then
remove `BASTION_BOOTSTRAP_ADMIN_PASSWORD` from the environment or secret store.
If any account already exists the bootstrap is skipped with a warning, so a
restart can never reset credentials.

### CLI environment

The `bastionsql` CLI reads these on the operator's machine; flags override them.

| Variable | Purpose |
|---|---|
| `BASTION_SERVER` | Control plane URL (`--server`) |
| `BASTION_TOKEN` | Author token for control plane commands (`--token`) |
| `BASTION_DATA_SERVER` | Data plane URL for `discover`, `describe` and `call`, when it differs from the control plane (`--data-server`) |
| `BASTION_CONSUMER_TOKEN` | Consumer credential for data plane commands; a context can name another variable (`--consumer-token`) |
| `BASTION_DELEGATED_TOKEN` | End-user token sent as `X-Delegated-User-Token` on `call` for OBO APIs |
| `BASTION_CONTEXT` | Named CLI context to use (`--context`) |
| `BASTION_CONFIG` | Path of the CLI configuration file (default under the user's home directory) |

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

Split-plane role responsibilities: `--role=control` and `--role=all` own schema
migrations, first-admin bootstrap and background maintenance (webhook delivery,
email notifications, retention pruning, auth-state and rate-limit cleanup, audit
checkpoints). `--role=data` runs no DDL migrations and starts none of those
workers; it refuses to start until the metadata database already contains applied
migrations. Start control replicas first (Compose split does this via
`depends_on: service_healthy`; Kubernetes `role=data` pods retry until migrations
exist).

Split-plane Compose deployment:

```bash
POSTGRES_PASSWORD="replace-with-strong-db-password" \
BASTION_MASTER_KEY="replace-with-strong-32-char-master-key" \
BASTION_AUDIT_HMAC_KEY="replace-with-strong-32-char-audit-key" \
BASTION_PARAM_HASH_KEY="replace-with-strong-param-hash-key" \
  docker compose -f deploy/docker-compose.split.yml up -d --build
```

Both planes publish on `127.0.0.1` (`4174` control, `4175` data). To expose a
plane on another interface, replace the `127.0.0.1` prefix in its `ports` entry
(for example `"0.0.0.0:4174:4174"`) or replace the `ports` list in a Compose
override file.

---

### Datasource accounts

Give every datasource its own database account with only the privileges its APIs need. The SQL firewall is one layer; the database account is the one that cannot be bypassed.

- **Read-only APIs:** grant `SELECT` on the schemas or views the APIs use and nothing else.

| Dialect | Statement check | Runtime read-only guard |
| --- | --- | --- |
| PostgreSQL, MySQL | Full SQL parser | Read-only transaction |
| SQLite | Full SQL parser | Read-only connection |
| StarRocks/Doris, ClickHouse | Full SQL parser | None: these engines lack read-only transactions |
| Trino | Hand-written analyzer | Read-only transaction |
| Oracle | Hand-written analyzer | Read-only transaction (`SET TRANSACTION READ ONLY`) |
| SQL Server | Hand-written analyzer | None: go-mssqldb has no read-only transaction |

Oracle reads run in a transaction whose first statement is `SET TRANSACTION READ ONLY`; if that statement fails, the read fails instead of running unguarded. A read-only transaction cannot read a table whose definition changed after the transaction started, so a query against a table created or altered within the last second can fail with ORA-01466; retrying succeeds. SQL Server has no statement that makes a transaction read-only, and the `ApplicationIntent=ReadOnly` connection option only routes to readable secondaries in an availability group, so it does not block writes on a standalone server.

For every dialect without a runtime guard, and for the hand-written analyzers, a read-only account is required, not optional: no DML grants (for example no `db_datawriter`), no linked-server or database-link access, no `EXECUTE` on procedures, and for Trino a catalog with only the tables the APIs need. A read-only transaction does not stop a procedure or function that commits in its own (autonomous) transaction, so the account rules still apply to Oracle and Trino.
- **Write APIs:** use a separate datasource and account limited to the target tables and operations.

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

  Exports are signed with a domain-separated HMAC derived from the audit key;
  imports reject unsigned or tampered bundles. Both instances must share
  `BASTION_MASTER_KEY` (or `BASTION_AUDIT_HMAC_KEY`) for a snapshot to import.
- **OAuth access token signing & rotation**: OAuth access tokens (`bsql_o_*`) are
  HMAC-SHA256 signed with a dedicated subkey derived from `BASTION_MASTER_KEY`
  (KDF label `oauth-signing-v2`), domain-separated from the keyset cursor /
  parameter key (`BASTION_PARAM_HASH_KEY`) and the audit HMAC key. All replicas
  that must accept each other's tokens (control plane and data plane in split
  deployments) must share `BASTION_MASTER_KEY`. To rotate without invalidating
  in-flight tokens, set `BASTION_PREVIOUS_MASTER_KEY` to the retiring master key
  on every replica: new tokens are signed with the new master key while tokens
  signed with the previous key are still verified until they expire (access
  tokens are short-lived and stateless). Remove `BASTION_PREVIOUS_MASTER_KEY`
  once the old token lifetime has elapsed.
- **Audit Chain, External Checkpoints & Envelope Key Rotation**:
  ```bash
  bastionsql audit verify --store-dsn /data/bastionsql-meta.db \
    --checkpoint /backups/audit-checkpoint.json
  bastionsql audit checkpoint --store-dsn /data/bastionsql-meta.db \
    --out /backups/audit-checkpoint.json
  bastionsql key rotate --new-key-id k2 --new-secret "<new-32-char-key>" --old-secret "<old-key>"
  ```

  Copy the checkpoint to append-only storage or a timestamping service. Set
  `BASTION_AUDIT_CHECKPOINT_FILE` to have the server refresh it daily, and/or
  `BASTION_AUDIT_CHECKPOINT_URL` (+ `BASTION_AUDIT_CHECKPOINT_TOKEN`) to POST
  the same JSON to an external sink — the sink must store anchors append-only,
  since a rewritable sink defeats the purpose. Checkpoint delivery failures do
  not affect serving; the next daily tick retries.
- **Transforms**: `starlark-transform` is built into the binary with zero IO,
  step limits, and timeouts (recommended for row reshaping). `python-transform`
  prefers an isolated HTTP sidecar via `BASTION_PYTHON_SIDECAR_URL`
  (`deploy/python-sidecar`, optionally authenticated with
  `BASTION_PYTHON_SIDECAR_TOKEN`). Setting `BASTION_PYTHON_TRANSFORM_ENABLED=true`
  without `BASTION_PYTHON_SIDECAR_URL` fails closed unless
  `BASTION_PYTHON_ALLOW_LOCAL=true` explicitly opts into the local subprocess
  fallback (`BASTION_PYTHON_BIN`). The local sandbox runs a separate process
  with a hard timeout, an 8 MB output cap, and Unix rlimits as defence in depth.
- **CLI Diagnostics**:
  ```bash
  bastionsql doctor
  ```
