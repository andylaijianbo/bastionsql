# DataAPI Studio

DataAPI Studio is an internal data API platform for SQL and Python data developers. It exists to turn governed SQL-backed data access into reusable HTTP APIs without depending on Java application development.

## Language

**SQL API**:
An HTTP API whose primary data logic is governed SQL, including allowed create, read, update, and delete operations, plus optional Python post-processing.
_Avoid_: script API, low-code endpoint, magic interface

**API Catalog**:
The searchable inventory of SQL APIs, grouped by business domain, status, owner, and data source.
_Avoid_: menu, endpoint list

**Authoring Workspace**:
The screen where a data developer defines SQL, parameters, response fields, and operational guardrails for an API.
_Avoid_: editor, IDE

**Debug Run**:
A test execution of an API with sample parameters, response preview, execution timing, and logs.
_Avoid_: preview, try it

**Publish Review**:
The governance step that compares changes, runs automated checks, records approval, and controls production release.
_Avoid_: approval page, deploy page

**Approval Policy**:
The configurable rule that determines whether a SQL API change needs approval and who may approve it.
_Avoid_: workflow setting, publish setting

**Risk Rule**:
A rule that turns a normally approval-free API change or API call into a warning, approval requirement, or hard block.
_Avoid_: approval switch, manual checkpoint

**Guardrails**:
Platform-enforced limits that protect databases, data consumers, and sensitive data when an API runs.
_Avoid_: settings, advanced options

**Consumer Impact**:
The visible effect a change may have on downstream systems that call an API.
_Avoid_: usage stats

**Data Source**:
A managed connection to an analytical or operational database that SQL APIs can query.
_Avoid_: database config, connection string

**API Consumer**:
A person or system that discovers, requests access to, and calls a published SQL API.
_Avoid_: caller, downstream user

**API Administrator**:
The role responsible for approving API access requests for both people and systems.
_Avoid_: business owner, platform admin

**System Role**:
A non-person identity representing an internal system that calls a SQL API.
_Avoid_: shared user, service password

**System Role Source**:
The authoritative enterprise identity or application registry that owns system role identity and ownership.
_Avoid_: API gateway config, local role list

**Developer Owner**:
The developer or team that creates and maintains a SQL API.
_Avoid_: creator, maintainer

**Primary User**:
The data developer or backend developer who creates, tests, publishes, and maintains SQL APIs on the platform.
_Avoid_: business user, general employee

**Business Owner**:
The business-side owner who can inspect API usage and meaning but does not necessarily publish implementation changes.
_Avoid_: stakeholder, sponsor

**Field Permission**:
Access control that determines which response fields an API Consumer is allowed to see, based on a combination of consumer identity, role, department, system, and API policy.
_Avoid_: column filter, field mask

**Field Permission Conflict**:
A configuration state where multiple field permission rules give incompatible allow or deny results for the same API Consumer and response field.
_Avoid_: permission bug, duplicate setting

**Platform Data Source Account**:
A centrally managed database account used by the platform, with access allocated through platform permissions rather than personal database credentials.
_Avoid_: shared password, developer DB account

**Failure Response**:
An explicit error returned when a SQL API cannot complete successfully.
_Avoid_: fallback result, silent empty response

**Error Code**:
A stable platform-defined code that classifies a failure response for both people and systems.
_Avoid_: error message, exception text

**API Asset View**:
Read-only visibility into an API's purpose, owner, usage, documentation, and operational state.
_Avoid_: business admin page

**Python Package Registry**:
The internal package source for Python post-processing dependencies, with approved versions and scan status.
_Avoid_: uploaded scripts, dependency folder

**Runtime Version Lock**:
The rule that a SQL API runs against explicitly selected Python package versions rather than floating latest versions.
_Avoid_: latest package, auto-upgrade

**Batch Write Audit**:
The audit record for bulk create, update, or delete operations, stored as an execution summary rather than complete before-and-after row copies.
_Avoid_: full row backup, change dump

**Single-Row Write**:
A create, update, or delete operation that targets one row through a stable primary key or unique business key.
_Avoid_: small write, safe write

**Batch Write**:
A create, update, or delete operation that may affect multiple rows or whose affected row count is not known before execution.
_Avoid_: bulk change, mass update

**Batch Approval Threshold**:
The affected-row count above which a batch update or delete requires approval.
_Avoid_: batch size setting, row limit

**Impact Summary**:
A compact record of a write operation's affected scope, including parameters, row counts, batch ID, trace ID, and risk checks.
_Avoid_: audit note, log line

**Python Runtime Limit**:
A platform-enforced boundary for Python post-processing, such as timeout, memory, CPU, network, file system, or payload size.
_Avoid_: Python setting, sandbox option

**Workspace**:
The on-disk root that holds SQL API definition files and kernel-owned state for one Studio instance.
_Avoid_: project folder, repo, app directory

**API Bundle**:
The directory of one SQL API: agent-editable definition files plus kernel-owned state.
_Avoid_: API project, endpoint folder, API package

**Definition Files**:
The human- and agent-editable files that specify a SQL API's route, SQL, parameters, and response fields.
_Avoid_: source files, spec files, manifest

**Studio Kernel**:
The authority that applies governance and lifecycle rules to a SQL API in a Workspace.
_Avoid_: backend, engine, service layer

**Edit Lock**:
An exclusive, time-limited claim on a SQL API that must be held before definition changes or authoring-side lifecycle writes.
_Avoid_: mutex, file lock, checkout, pessimistic lock

**Lock Holder**:
The actor currently allowed to mutate that SQL API's definition.
_Avoid_: owner, editor, current user
