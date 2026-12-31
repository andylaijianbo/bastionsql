# Security Policy

## Security Model Summary

BastionSQL is engineered as a governed zero-trust boundary between AI agents, human developers, and enterprise databases or internal APIs. Core security controls include:

1. **Control / Data Plane & Token Isolation (`--role=control|data|all`)**
   - Control Plane (`/api/v1/*`, `/api/v2/*`, `/auth/*`, `/mcp-author`, static workbench) accepts human cookie+CSRF sessions or author bearer tokens (`bsql_a_*`) and explicitly rejects consumer credentials (`bsql_c_*`) with `403`.
   - Data Plane (`/svc/*`, `/mcp`) accepts scoped consumer credentials (`bsql_c_*`) and rejects author tokens (`bsql_a_*`) with `401`.
   - Authoring MCP (`/mcp-author`) exposes six authoring tools: list datasources, introspect schema, save draft, debug run, propose candidate and run acceptance. Every other tool name, including any `approve`, `reject`, `activate`, `rollback`, `publish` or `delete_release` tool, is refused in-band with `BASTION_FORBIDDEN`; release approval and activation stay with a human reviewer in the Control Plane.

2. **Governance, RBAC & Separation of Duties**
   - Built-in RBAC (`platform-admin`, `security-admin`, `api-admin`, `reviewer`, `author`, `viewer`) plus custom DB roles that cannot shadow built-ins. Service (`kind: service`) accounts cannot hold `iam:manage` or `api:approve`.
   - Separation of Duties prevents candidate proposers from self-approving releases (`BASTION_ALLOW_SELF_APPROVAL=false` by default). Exclusive edit locks prevent conflicting concurrent contract edits.
   - Redacted Snapshot Bundles strip upstream HTTP headers on export (`bundle.Export`), reject arbitrary unhashed overrides on import (`bundle.Import`), and fail closed in every mode if `BASTION_MASTER_KEY` is missing (unless `BASTION_ALLOW_EPHEMERAL_KEYS=true` is explicitly set for local development; `BASTION_ALLOW_PRIVATE_IP` does not waive the requirement, and `bastionsql demo` opts in itself).

3. **SSRF, SQL AST, OBO & Runtime Guardrails**
   - **SSRF DNS Pinning (`internal/engine/datasource/netpin.go`)**: Validates and pins resolved IPs at dial time, blocking metadata/link-local addresses (`169.254.169.254`, `fd00:ec2::254`) and unallowlisted private IPs/hostnames across datasources, webhooks, OIDC JWKS, and HTTP upstreams.
   - **WASM SQL AST Firewall (`internal/kernel/sqlast/`)**: Validates SQL using `wasilibs/go-pgquery` (PostgreSQL/SQLite) and `tidb/pkg/parser` (MySQL), blocking multi-statements, locking clauses (`FOR UPDATE`/`SHARE`), `SELECT INTO`, data-modifying CTEs, side-effect functions, and writes lacking `WHERE` (or tautological `WHERE 1=1`).
   - **Read-only analyzer for SQL Server, Oracle and Trino**: these dialects use a hand-written tokenizer, not a full parser. It rejects writes, system catalogs (`sys` at any qualifier, `V$`/`V_$`/`X$`/`DBA_`/`CDB_` views, `system.*`), SQL Server linked-server names and locking hints, Oracle database links, and Trino pass-through table functions. Deploy these datasources with a read-only account ([docs/ops/deployment.md](docs/ops/deployment.md#datasource-accounts)); the analyzer is defence in depth for them. Where the driver allows it, reads also run in a read-only transaction (PostgreSQL, MySQL, Trino, Oracle) or connection (SQLite), and SQL Server and Trino reads are row-bounded at the query's top level; the same section lists which dialects lack a runtime guard.
   - **On-Behalf-Of (OBO) Row-Level Isolation & OIDC**: Rejects caller-supplied `__actor_*` / `__bastion_obo_*` / `__bastion_ks_*` parameter spoofing, enforces `X-Delegated-User-Token` (`bsql_a_*` or OIDC RS256/ES256 JWT verified via coalesced JWKS), and injects server-owned row predicates.
   - **Field Masking, CIDRs & Rate Limiting**: `Denied` fields are omitted from OpenAPI/MCP schemas and execution output (`BASTION_FIELD_DENIED` if requested). Consumer CIDR allowlists support trusted-proxy right-to-left `X-Forwarded-For` verification when `--trust-proxy` is enabled.

4. **Tamper-Evident Audit Chain & Encryption at Rest**
   - Governance mutations are recorded atomically in an HMAC-SHA256 hash-chained audit ledger (`bastionsql audit verify`, `/api/v1/audit`). Subkeys for audit HMAC and parameter hashing are derived cleanly via HKDF-style domain-separated HMAC (`deriveSubkeyHex`).
   - Datasource credentials and webhook secrets are encrypted at rest with versioned AES-256-GCM keys (`bastionsql key rotate`).
   - Portable snapshots are signed with a domain-separated HMAC; imports reject unsigned or tampered bundles. External checkpoints (`bastionsql audit checkpoint`, `audit verify --checkpoint`) detect truncation or rewriting of the local audit table.
   - Webhook deliveries carry stable event IDs and per-hook leases, so replicas sharing a store deliver each event once.

5. **Optional Python Transform Sandbox**
   - `python-transform` capabilities run a read-only SQL query, then execute a user-defined `transform(payload)` in a separate process with a hard timeout, an 8 MB output cap, and Unix CPU/memory/file-size rlimits.
   - The feature is disabled unless `BASTION_PYTHON_TRANSFORM_ENABLED=true` and `BASTION_PYTHON_BIN` resolves. It is defence in depth, not a security boundary: run it in a container without network access and with a read-only root filesystem.

## Supported Versions

| Version / Branch | Status | Security Support |
|---|---|---|
| `2.x` (`main`, upcoming 2.0) | Active | Supported — receives security fixes and supply-chain updates |
| `1.x` (`v1.0.0`) | Superseded | No maintenance branch; security fixes land on `main` only. Upgrade to 2.0 ([migration guide](docs/guides/migrating-to-2.0.md)) |

## Reporting a Vulnerability

**Do not open a public GitHub issue for suspected security vulnerabilities.**

Please report security issues privately through GitHub Security Advisories (**Security → Advisories → Report a vulnerability**) or private maintainer contact with subject `[SECURITY] BastionSQL Vulnerability Report`.

Please include affected endpoints/packages, reproduction steps or PoC, and impact assessment. We aim to acknowledge within **2 business days** and provide initial triage within **5 business days**.
