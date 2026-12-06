> [!NOTE]
> **Archived Legacy Document (`baseline-node-freeze`)**: This PRD describes the frozen Node.js prototype. The active BastionSQL v1.0 Go + React architecture lives in [README.md](../../README.md) and [docs/plans/bastionsql-go-v1-plan.md](../plans/bastionsql-go-v1-plan.md).

# DataAPI Studio PRD

Scope update (2026-10-03): The first delivery is the read-only [Governed consumption MVP](docs/superpowers/specs/2026-10-03-governed-consumption-mvp-design.md) — central Studio Server, real execution, HTTP and MCP consumption, per-consumer Access Bindings. Write execution, Python runtime, and package governance in this PRD remain product scope and are deferred (ADR-0017, ADR-0024).

## 1. Product Positioning

DataAPI Studio is an internal developer platform for building, governing, and operating SQL-backed HTTP APIs.

The primary users are data developers and backend developers. The platform should help them turn SQL and optional Python post-processing into reusable APIs without relying on Java developers for every API change.

Business users and API consumers can discover, inspect, and request access to APIs, but they are not the main authoring audience.

## 2. Problem

Internal data sharing often depends on one of three paths:

- Developers write custom Java services for each data API.
- Data teams share SQL scripts, dashboards, or manual extracts.
- Teams use low-code API tools that are fast at first but hard to govern over time.

These paths create recurring problems:

- API delivery depends on Java development capacity.
- SQL ownership, API ownership, and data ownership are unclear.
- CRUD APIs are risky without approval, audit, and rollback controls.
- Python enrichment is useful but hard to govern without package and version control.
- Downstream systems need stable error codes, docs, and runtime behavior.

## 3. Goals

- Let developers create SQL APIs with clear route, method, parameters, response fields, and guardrails.
- Support read and optional create, update, delete operations under configurable policy.
- Support Python post-processing with internal package registry, version lock, and security scanning.
- Provide field-level permissions in the first version.
- Provide publish review, approval, release, rollback, and run history.
- Provide batch write audit through summary logs instead of full before-and-after row copies.
- Provide unified error codes for people and system callers.
- Provide API catalog and API asset views for discovery and governance.

## 4. Non-Goals

- Not a general low-code application builder.
- Not a BI dashboard replacement.
- Not a public API gateway.
- Not a full data warehouse permission system.
- Not a free-form notebook or script IDE.
- Not intended for business users to author complex APIs directly in the first version.

## 5. User Roles

| Role | Main Need | Permissions |
|---|---|---|
| Developer Owner | Create, test, publish, maintain APIs | Authoring, debug, review, publish based on policy |
| Reviewer | Approve risky changes | Review SQL diff, policy checks, release risk |
| API Consumer | Discover and call APIs | View docs, request access, receive stable errors |
| API Administrator | Manage API access for people and systems | Approve access requests, bind system roles, review consumer scope |
| Business Owner | Understand API assets | View purpose, owner, usage, docs, runtime state |
| Platform Admin | Configure guardrails | Manage data sources, policies, packages, error codes |

## 6. First-Version Scope

### API Authoring

- Create SQL API.
- Select HTTP method.
- Define route.
- Bind data source.
- Write SQL.
- Detect parameters.
- Define response fields.
- Configure timeout, max rows, cache, rate limit, and allowed network scope.

### CRUD Support

- Developers can choose whether an API supports SELECT, INSERT, UPDATE, or DELETE.
- Default policy does not require approval.
- Approval is triggered only when the API matches configured risk rules.
- UPDATE and DELETE must distinguish single-row writes from batch writes.
- Single-row UPDATE or DELETE can run without approval by default when a stable primary key or unique business key is present.
- Batch UPDATE or DELETE must run impact estimation before execution.
- Batch UPDATE or DELETE affecting 1,000 rows or fewer can run without approval by default, but must show a warning and write batch audit.
- Batch UPDATE or DELETE affecting more than 1,000 rows requires approval.
- DELETE without a WHERE clause, UPDATE without a WHERE clause, and unknown affected-row scope must be blocked.

### Field Permissions

- Field permissions are required in the first version.
- Permissions can be based on consumer, role, department, system, and API policy.
- Field permission conflicts must be detected during configuration.
- Conflicts should produce clear validation prompts before publish.
- A denied field should win over an allowed field unless a more specific policy explicitly overrides it.
- Denied fields must not be returned silently.
- Access denial should return a unified error code.

### Python Runtime

- Python dependencies come from Nexus Repository as the internal PyPI package registry.
- Packages require version locking.
- Package versions require security scanning with `pip-audit` and OSV-Scanner.
- Runtime images and file system artifacts should be scanned with Trivy.
- Long-term dependency governance should support SBOM tracking through Dependency-Track when available.
- APIs bind to explicit package versions.
- Production should not use floating latest versions.
- Python runtime should default to internal-network-only access.
- Recommended default timeout: 3 seconds for synchronous API calls.
- Recommended maximum timeout: 10 seconds unless explicitly approved.
- Recommended memory limit: 512 MB per execution.
- Recommended CPU limit: 1 core per execution.
- Recommended response payload limit after Python processing: 10 MB.
- File system access should be temporary and isolated per execution.
- External internet access should be blocked by default and require explicit approval.
- Python post-processing should not perform direct database writes in the first version.
- Runtime failures should return unified Python error codes with trace IDs.

### Publish Review

- Publish review shows SQL diff, field changes, policy checks, consumer impact, and runtime risk.
- Approval rules are configurable.
- Default policy does not require approval.
- Risk rules can require API Administrator, reviewer, or platform admin approval.
- Production release should create a version that can be rolled back.

### API Access Requests

- API access requests are approved by the API Administrator.
- Access requests must support both people and system callers.
- System callers should be represented by system roles instead of personal accounts.
- Recommended system role source: enterprise IAM or SSO for identity, combined with the internal application registry for system ownership.
- API Gateway should enforce tokens and traffic policy, but should not be the source of system role ownership.
- Platform-local system roles can be used only as an MVP fallback when no enterprise source is available.
- Approval should include consumer identity, system role, allowed fields, environment, rate limit, and expiration when needed.

### Batch Write Audit

- Batch write and delete operations record summary audit logs.
- Single-row writes and batch writes must be classified separately.
- Logs include API, actor, consumer, SQL template, parameter hash, data source, affected rows, batch ID, trace ID, approval reference, timing, and risk checks.
- Logs do not store full before-and-after row copies by default.
- Audit hot data retention is 180 days.
- Audit archive retention is 3 years.
- Run history detail retention is 90 days.
- Aggregated run metrics retention is 1 year.

### Error Codes

- All failures return explicit error codes.
- Empty fallback responses are not allowed for failures.
- Error response includes code, message, trace ID, and optional details.
- Retry guidance is required for retriable failures.

## 7. Core Screens

- Workspace Home
- API Catalog
- SQL API Authoring
- Debug Run
- Publish Review
- API Consumer View
- Review Inbox
- Run History
- Rollback Release
- Monitoring
- Data Sources
- Python Package Registry
- Field Permissions
- CRUD Risk Policy
- Batch Write Audit
- Unified Error Codes
- Settings

## 8. Success Metrics

| Metric | Target Direction |
|---|---|
| Time to create an internal SQL API | Lower than custom Java service path |
| API publish lead time | Shorter while keeping approval traceable |
| Java developer dependency | Reduced for routine SQL API changes |
| Failed API calls with clear error code | Near 100% |
| Production APIs with owner and docs | Near 100% |
| CRUD APIs with audit coverage | 100% |
| APIs using locked Python package versions | 100% |

## 9. Operational Defaults

| Area | Default |
|---|---|
| Internal Python package registry | Nexus Repository |
| Package vulnerability scan | `pip-audit` + OSV-Scanner |
| Image and file system scan | Trivy |
| Long-term dependency governance | Dependency-Track when available |
| First-version data sources | PostgreSQL, MySQL, SQL Server, ClickHouse |
| API latency target | p95 under 500 ms |
| Default API timeout | 3 seconds |
| Maximum API timeout | 10 seconds unless explicitly approved |
| Default API rate limit | 100 requests per minute per API |
| Platform availability target | 99.9% |
| Audit hot retention | 180 days |
| Audit archive retention | 3 years |
| Run history detail retention | 90 days |
| Aggregated run metrics retention | 1 year |

## 10. Key Risks

| Risk | Control |
|---|---|
| Unsafe write APIs | CRUD policy, approval, guardrails, batch audit |
| Sensitive field exposure | First-version field permissions |
| Package supply-chain risk | Internal registry, scan, version lock |
| Unclear ownership | Developer owner and business owner separation |
| Hard-to-debug failures | Unified error codes and trace IDs |
| Platform becomes too broad | Developer-first positioning and non-goals |

## 11. Open Questions

- None for the current PRD baseline.
