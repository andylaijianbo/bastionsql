# Operational manual: deploy, upgrade, roll back, back up, restore, size

This manual is written from the real entry points and configuration schema of
this repository. It is the reference a second operator follows; the roadmap's
"deploy from an empty directory in a clean environment" gate is still **open**
because no container engine exists in the authoring environment, so the
artifacts in `deploy/` have not been built or run here.

## 1. What a deployment consists of

| Piece | Real artefact | Notes |
| --- | --- | --- |
| Server process | `node src/cli/bin.js server start --config <file>` | One process per instance; stateless except caches |
| Metadata store | PostgreSQL (ADR-0026) | Versioned migrations run at startup under a lock |
| Static workbench | `index.html`, `styles.css`, `app.js` | Served by the same process |
| Business data sources | PostgreSQL / MySQL | Registered and encrypted at rest |
| Coordination | The same PostgreSQL server | Shared rate limit, job leader election, health state |

## 2. Configuration

`deploy/studio-server.example.yaml` is the reference. Validation is strict: an
unknown key, an out-of-range budget or a missing secret is a startup error.
Secret *names* are configured; secret *values* come from the environment
(`DATAAPI_SECRET_KEY`, `DATAAPI_PARAM_HASH_KEY`, `DATAAPI_STORE_PG_URL`, and any
`*Env` reference such as `bindPasswordEnv`).

An optional versioned key ring (ADR-0034) rotates the data source key without
downtime. `secrets.keyRing.activeVersion` is configuration; the material comes
from the configured **master-key source**, and exactly one source may be named:

* `source: env` (the default) — `keys` maps each version to an environment
  variable *name*; a literal secret pasted into the file is rejected by the same
  reference validator as every other `*Env` value.
* `source: file` — one JSON document `{"<version>": "<material>"}`, absolute
  path, re-read on each load so a rotation that rewrites it is picked up.
* A KMS/Vault source is an interface this build does not ship (it needs network
  access, credentials and a trust decision that belongs to the operator). An
  unregistered source name, including `external`, fails at startup with the list
  of known sources rather than falling back to anything.

Which source is active, and the versions it provides, is reported without
material at `GET /manage/keys` and `dataapi keys status`.

Required before the first start:

```
DATAAPI_SECRET_KEY        >= 32 characters  (credential + session + audit-chain keys)
DATAAPI_PARAM_HASH_KEY    >= 32 characters  (parameter hashing)
DATAAPI_STORE_PG_URL      postgresql://user:password@host:5432/dbname
```

## 3. First start from an empty database

```
node src/cli/bin.js server start --config /etc/dataapi/studio-server.yaml
```

* Migrations are applied by the first instance; other instances wait on the
  migration lock.
* `/readyz` reports `503` until the schema is migrated and readable.
* Without `DATAAPI_BOOTSTRAP_ADMIN`, create the first administrator explicitly:

```
node src/cli/bin.js server bootstrap --config /etc/dataapi/studio-server.yaml \
  --admin admin --token-file /root/.dataapi/bootstrap-token
```

Then sign the CLI in with the device flow; the token file stays owner-only:

```
node src/cli/bin.js login --server https://studio.internal.example
node src/cli/bin.js whoami
```

## 4. Upgrade

1. Back up first (section 6).
2. Start the new image with the same configuration. Migrations are
   forward-only and each migration's checksum is verified.
3. A database whose recorded version is *higher* than the code version refuses
   to start, so older code never runs against a newer schema.
4. Watch `/readyz` and `/metrics` until every instance is ready, then confirm a
   known API still answers.

## 5. Rollback

* **Application rollback**: start the previous image. If the newer release
  already applied a migration, rolling back is valid only when the previous
  code accepts the newer schema; otherwise restore the pre-upgrade backup.
* **Release rollback** (per API): `dataapi api rollback <apiId>` moves the
  active release pointer back and is recorded in the activation history and the
  audit chain. Releases are immutable, so a rollback never rewrites history.

## 6. Backup and restore

* Metadata: `pg_dump` of the store schema (see `scripts/store-tools`).
* The **audit chain key** and any **external audit checkpoint** belong to the
  backup set: a restore that loses the chain key cannot verify the restored
  audit rows.
* External checkpoint:
  `dataapi audit checkpoint --path /outside/checkpoint.json` writes a signed
  head outside the database. Keep it in a different failure domain.
* Restore into a fresh schema and verify before serving:

```
pg_restore ...            # or: psql < dump
node src/cli/bin.js audit verify --server https://studio.internal.example \
  --path /outside/checkpoint.json
```

## 7. Capacity

Every instance holds its own HTTP connections plus bounded pools: the store pool
(`store.max`), the coordination pool (`cluster.poolMax`) and one pool per
registered data source. Size the business database for
`instances x datasource-pool`, not for a single instance.
`docs/perf/2026-10-13-local-baseline.md` has the measured p50/p95 for this
prototype; real capacity targets depend on the business database and remain a
pending business decision.

## 8. Verification status

| Step | Status |
| --- | --- |
| Server start/stop, health, migrations, backup tools, audit verify | Executed by this repository's tests (see `docs/issues/`) |
| Dockerfile / Compose build and run | **`docker build` not executed in the authoring environment (no container engine)**; the `container` job in `.github/workflows/ci.yml` builds the image and probes `/readyz`. What IS executed locally: `tests/deploy/dockerfile.test.js` parses `deploy/Dockerfile` with the pinned `dockerfile-ast` (`tools/dockerfile/install.js`) and checks the instruction stream — pinned base image, dependency install before the source copy with `--omit=dev --ignore-scripts`, a single non-root `USER` after the last `RUN`, the declared port/volume, an `ENTRYPOINT` whose `server start` the CLI really dispatches, and a `HEALTHCHECK` that probes the configured port. It also checks the Compose posture (read-only root, `no-new-privileges`, the read-only config mount, placeholder-only secrets) |
| Helm chart render | **Executed locally with the real binary.** `tests/deploy/helm-render.test.js` runs `helm lint` and `helm template` from the pinned, checksum-verified Helm 3.16.4 fetched by `tools/helm/install.js` (sha256 per platform is in that file), then feeds the rendered ConfigMap's `studio-server.yaml` into the server's own `normalizeServerConfig`, checks that the container port, Service port and probes agree with it, that the command equals the image entry point, that every secret is a `secretKeyRef`, and that both `fail` guards refuse an unsatisfiable release. **Not** executed: `helm install`/`upgrade` against a cluster, and the chart's `serviceMonitor`/`pdb` behaviour |
| Clean-environment timed deployment (no containers) | Executed: `npm run drill:deploy` |
| Publish → activate → consume, v1 → current schema upgrade, newer-schema refusal, restore-and-consume | Executed by the same drill: `npm run drill:deploy` starts a real PostgreSQL from the `embedded-postgres` devDependency, registers it as a data source, publishes and activates a release through the management API, invokes it through `/svc`, migrates a released v1 database forward while it keeps serving, proves the "newer than the code" refusal, and invokes the restored release again |
| Real-bind gate (LDAP) | **Executed locally in-process; the OpenLDAP container run is still the gate.** `tests/ldap/openldap-real-bind.test.js` seeds a directory over LDAP itself and then requires: a correct password to bind, a wrong password and an empty one to be refused, an unknown user to match nothing, a disabled account to be refused, a group membership change to move a role on the next sign-in *and* on the sync path, and every injected username to match no entry. It has two modes and never skips: with `DATAAPI_TEST_LDAP_*` set it talks to the container the `openldap` job starts (the gate); with none set it starts the LDAPS directory in `tests/fixtures/ldap/in-process-directory.js` (`ldapjs-promise`, pinned in `tools/ldap-directory`, on the checkout's own test certificate — no new key material, verification never disabled). A *partly* set environment is a failure, never a silent fallback. The in-process run exercises real bind refusal, search scope/filtering and group modification, but it is not OpenLDAP: it does not exercise OpenLDAP's schema, ACLs or TLS stack, which is why it runs the gate without being the gate. `tests/server/ldap-openldap-fixture.test.js` still executes the half that needs no directory at all. Treat the container job's first green run as the gate |

## 9. Native SQLite runtime (review-165)

The Node runtime bundles its own SQLite. The supply-chain report records the
real `sqlite_version()` next to the Node version, because `npm audit` cannot see
it:

```
node -e "const {DatabaseSync}=require('node:sqlite');const d=new DatabaseSync(':memory:');console.log(d.prepare('SELECT sqlite_version() AS v').get().v)"
```

Current runtime: `v22.22.1` with native SQLite `3.51.2`, recorded in
`.cache/supply-chain/<run>/report.md` as `native sqlite:`.

Connection and write model of this project, in the terms the SQLite WAL-reset
note uses (a file touched by at least two connections that write/checkpoint from
different threads or processes):

* The server, the CLI and the retention/health jobs each open **one** SQLite
  connection, and their writes are serialized through the store's single queue,
  so there is no multi-writer checkpoint in a single process.
* The isolated export worker (`scripts/store-tools/export-worker.js`) is the one
  place a **second process** opens the same database. It is read-only
  (`readonly` connection, no writes) and its deadline is bounded, so it does not
  write or checkpoint concurrently.
* SQLite is the single-node pilot / development store (ADR-0025). Production
  runs PostgreSQL, where this concern does not apply.

Supported scenario for SQLite: one writer process plus read-only exporters on a
runtime whose native SQLite is at or above the version recorded above. Before a
deployment that changes Node, re-run the command above and compare it with the
recorded value; a runtime that reports a different native SQLite version must be
re-evaluated rather than assumed equivalent.

## 10. The consumer-facing HTTP surface

One process answers four surfaces, all on the same listener:

| Prefix | Who calls it | Credential |
| --- | --- | --- |
| `/manage/...` | the workbench and the CLI | author token (`dpat_`) or a signed-in session |
| `/svc/...` | consumers (the callers of published APIs) | consumer credential (`dapi_`) |
| `/mcp` | MCP clients | consumer credential |
| `/healthz`, `/readyz`, `/metrics`, `/auth/...` | probes, the scraper, the login flow | none / metrics token / none |

The consumer surface is the serving root the published examples build their URL
from, because a consumer-scoped OpenAPI document publishes no `servers` entry
(ADR-0036):

```
GET  /svc/_catalog                  # this consumer's catalog (prod)
GET  /svc/{dev|test|prod}/_catalog  # the explicit-environment form
GET  /svc/_openapi                  # the consumer-scoped OpenAPI 3.1 document
<METHOD> /svc/{api path}            # calling a published API, e.g. GET /svc/customers/7
```

`/svc/...` is the production environment (legacy compatibility); `/svc/{env}/...`
selects `dev`, `test` or `prod` explicitly — both `_catalog` and `_openapi` have
that form too — and is only accepted when that environment has a matching active
release. So set `$DAPI_BASE_URL` to the root, for example
`https://studio.internal.example/svc`, and every published example becomes a
runnable command (`$DAPI_CONSUMER_TOKEN` is the consumer credential).

Each operation in the document carries `x-dataapi-http-example` and
`x-dataapi-example-execution`. The latter is the outcome of a check against the
operation the example accompanies — `{status: "validated"}` or `{status:
"invalid", reason}` with the mismatch named — so an example is only published as
runnable when it agrees with the parameters, request body and method it claims
(ADR-0036 addendum).
