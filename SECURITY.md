# Security Policy

## Security Model Summary

DataAPI Studio is designed as a governed execution boundary between AI agents, human developers, and enterprise data sources. Its core controls include:

1. **Control / Data Plane Isolation (`--role=control|data|all`)**
   - Studio Server supports splitting traffic between Control Plane instances (`--role=control`: `/manage/*`, `/auth/*`, static workbench, `/mcp-author`) and Data Plane instances (`--role=data`: `/svc/*`, `/mcp`).
   - Operational probes (`/healthz`, `/readyz`, `/metrics`) live on the dedicated `ops` surface; `/metrics` requires a dedicated metrics service token or `platform-admin` credential.
   - Authoring and consumption tokens are strictly separated: `/mcp-author` rejects consumer credentials (`dapi_*`), and consumer channels (`/svc/*`, `/mcp`) never expose authoring or approval operations ([ADR-0016](docs/adr/0016-ai-authoring-and-consumption.md), [ADR-0040](docs/adr/0040-agentic-discovery-authoring-mcp-and-guardrails.md)).

2. **Studio Server Single Authority ([ADR-0018](docs/adr/0018-central-instance-owns-publication.md), [ADR-0039](docs/adr/0039-studio-server-single-authority-and-typescript-migration.md))**
   - Local Workspaces (`apis/*`) are drafts only. All candidate hashing, risk evaluation, distinct-reviewer non-self-approval (`SQLAPI_SELF_APPROVAL`), environment-scoped release activation (`dev` / `test` / `prod`), rollback, consumer credentials, and execution happen exclusively in Studio Server (`src/server/`).
   - Authorization is centralized in a fail-closed policy table ([src/server/authorization/index.ts](src/server/authorization/index.ts), [ADR-0037](docs/adr/0037-authorization-table-and-scopes.md)).

3. **SSRF, SQL AST, OBO & Field Permission Enforcement**
   - **SSRF Protection ([src/server/datasource/net.js](src/server/datasource/net.js))**: Normalizes IPv4 and IPv6 (including IPv4-mapped IPv6), blocks link-local and cloud metadata addresses (`169.254.169.254`, `fd00:ec2::254`), and enforces `allowedHosts` and private-network rules across datasource connections, webhook notification channels, and `http-upstream` capability executors.
   - **SQL AST Analysis ([src/kernel/sql/index.js](src/kernel/sql/index.js))**: Uses dialect-aware AST parsing (`node-sql-parser`) to block `multiStatements`, locking reads (`FOR UPDATE`/`SHARE`), `SELECT INTO`, and dangerous side-effect functions; parameters are always bound, never string-concatenated. Read capabilities execute inside read-only transactions, and write capabilities (`sql-write`) gate batch mutations above `batchThreshold` unless an `approvalTicketId` is present.
   - **On-Behalf-Of (OBO) Delegation & Anti-Spoofing**: Caller parameters prefixed with `__actor_` are rejected (`SQLAPI_PARAM_INVALID`). When `delegatedUser` context is resolved, `allowedFields` are intersected with the consumer Access Binding allowlist and `__actor_id` / `__actor_team` are server-injected for declared system parameters.
   - **Field Permissions & Masking**: `Denied` columns are stripped from consumer schemas (`tools/list`, `resources/read`, `/svc/_catalog`, `/svc/_openapi`) and execution output; requesting a `Denied` field explicitly fails with `SQLAPI_FIELD_DENIED`. Fields configured with `exposure: "mask"` apply deterministic redaction (`redact`, `partial`, or `hash`).

4. **Tamper-Evident Audit Hash Chain & Envelope Encryption**
   - Every invocation and governance mutation is recorded atomically with a hash-chained audit sequence (`sequence`, `prevHash`, `bodyHash`, `hmac`, `keyVersion`) ([ADR-0033](docs/adr/0033-audit-integrity-and-external-checkpoints.md)).
   - Operators verify integrity and detect tail deletion against externally stored signed checkpoints via `dataapi audit checkpoint` and `dataapi audit verify`.
   - Datasource credentials are encrypted at rest with a versioned key ring ([ADR-0034](docs/adr/0034-versioned-key-provider-and-rotation.md)), kept separate from the audit HMAC key.

For the full asset inventory, trust boundaries, and known limitations, see [docs/security/threat-model.md](docs/security/threat-model.md) and [docs/security/supply-chain-threat-model.md](docs/security/supply-chain-threat-model.md).

## Supported Versions

| Version / Branch | Status | Security Support |
|---|---|---|
| `1.x` (`main`) | Active | Supported — receives security fixes and supply-chain updates |
| `src/serve/server.js` (`dataapi serve`) | Deprecated | Legacy local prototype surface only; unsupported for production use ([ADR-0039](docs/adr/0039-studio-server-single-authority-and-typescript-migration.md)) |

## Reporting a Vulnerability

**Do not open a public GitHub issue for suspected security vulnerabilities.**

Please report security issues privately through one of the following channels:

1. **GitHub Security Advisories**: Use the repository's **Security → Advisories → Report a vulnerability** workflow on GitHub.
2. **Direct Maintainer Contact**: If GitHub Advisories are unavailable in your mirror/fork, contact the repository maintainers privately with the subject `[SECURITY] DataAPI Studio Vulnerability Report`.

When reporting, please include:
- A clear description of the vulnerability and affected component/endpoint (e.g., `/svc`, `/mcp`, `/mcp-author`, `/manage`, `src/kernel/sql/`, or deployment artifacts).
- Reproduction steps or a minimal proof-of-concept.
- Assessment of impact (e.g., cross-team access, field permission bypass, SSRF, SQL injection, token leakage, or denial of service).

### Disclosure & Response Process

- We aim to acknowledge receipt within **2 business days** and provide an initial triage assessment within **5 business days**.
- Confirmed vulnerabilities are patched with regression tests (matching our `tests/server/security-regression.test.js` discipline) and documented in release notes before public disclosure.
- Please review [docs/security/threat-model.md](docs/security/threat-model.md) before reporting to check documented trust boundaries and out-of-scope deployment items.
