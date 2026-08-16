# Review Fix Issues

## Issue 1: Add CRUD authoring path

Status: Fixed

## What to build

Let a Developer Owner define both the HTTP method and SQL operation for a SQL API, including SELECT, INSERT, UPDATE, and DELETE. The authoring screen should make write classification, impact estimation, and blocking rules visible before publish.

## Acceptance criteria

- [x] Authoring exposes SELECT, INSERT, UPDATE, and DELETE as SQL operations.
- [x] Write APIs show single-row vs batch classification and impact estimation requirements.
- [x] Tests prove the CRUD authoring path is visible.

## Blocked by

None - can start immediately.

## Issue 2: Make denied Field Permission behavior explicit

Status: Fixed

## What to build

When a consumer requests denied fields, the prototype should show an explicit denial response with `SQLAPI_FIELD_DENIED` instead of presenting the request as allowed with fields silently removed.

## Acceptance criteria

- [x] Access simulation marks denied-field requests as denied.
- [x] The unified error code and trace ID are visible in the flow.
- [x] Tests prove denied fields are not silently removed.

## Blocked by

None - can start immediately.

## Issue 3: Complete Batch Write Audit records

Status: Fixed

## What to build

Show every required audit field on each batch write audit record so API Administrators can trace a batch write from API, actor, consumer, SQL template, parameters, data source, timing, risk checks, approval, and trace ID.

## Acceptance criteria

- [x] Each audit row includes SQL template, parameter hash, data source, timing, and risk checks.
- [x] Existing batch ID, API, operation, actor, consumer, affected rows, approval, and trace ID remain visible.
- [x] Tests check a full audit row, not only page-level text.

## Blocked by

None - can start immediately.

## Issue 4: Use Debug Run vocabulary consistently

Status: Fixed

## What to build

Rename the core debug workflow from preview language to Debug Run language, matching the project glossary.

## Acceptance criteria

- [x] Core controls use Debug Run wording.
- [x] Result and cURL labels avoid Preview wording.
- [x] Tests prove the updated labels are visible.

## Blocked by

None - can start immediately.

## Issue 5: Show governed Data Source access modes

Status: Fixed

## What to build

Data Sources should not imply the platform is read-only. Show read/write capability as governed per operation and policy, aligned with CRUD governance.

## Acceptance criteria

- [x] Data Source cards no longer show every source as Read-only.
- [x] Cards show operation access as governed by policy.
- [x] Tests prove the corrected access mode is visible.

## Blocked by

Issue 1: Add CRUD authoring path.
