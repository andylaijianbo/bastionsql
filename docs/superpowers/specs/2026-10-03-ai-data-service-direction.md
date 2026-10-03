# AI data service direction

Status: Product direction accepted; operating scope accepted on October 3, 2026 (read-only first consumption, one central instance). This is a decision record and discussion brief. The implementation design is [Governed consumption MVP](2026-10-03-governed-consumption-mvp-design.md), with decisions in ADR-0017 to ADR-0024.

## Accepted direction

The user selected the recommended options on October 3, 2026:

- Prioritize existing internal teams and business systems before a general external product.
- Support external AI agents both creating SQL APIs and consuming published SQL APIs.
- Keep the human workbench for review and management.

See [ADR-0016](../../adr/0016-ai-authoring-and-consumption.md) and the Authoring Agent / Consumer Agent definitions in [CONTEXT.md](../../../CONTEXT.md).

## Verified current boundaries

| Area | Current implementation | Design implication |
|---|---|---|
| Authoring | Web and CLI use the Studio Kernel; agents edit Definition Files | Preserve one authority for lifecycle rules |
| Consumption | Server exposes management operations, not execution of published business routes | A consumer execution path is new work |
| Debug Run | Generates three sample rows; does not execute SQL | Cannot validate business correctness or database performance |
| Approval | A boolean is retained after definition changes; reviewer identity is not authorized | Approval must correspond to specific content and an authorized reviewer |
| Identity | Actor IDs come from local configuration or caller-provided input | Actor labels alone cannot establish trusted identity |
| Workspace state | Ordinary files; editable by an agent with access to the directory | Local authoring instructions are not a security boundary |
| Edit Lock | Limited to one Workspace; acquisition uses separate read and write operations | Neither cross-clone coordination nor atomic concurrent acquisition is provided |
| Field access | Allowed/Denied flags apply uniformly to fields | Consumer-specific authorization is not yet implemented |

Evidence: `src/kernel/index.js`, `src/kernel/bundle.js`, `src/serve/server.js`, `src/cli/dataapi.js`, and [ADR-0015](../../adr/0015-edit-lock-is-exclusive-lease.md). Static governance catalogs are not evidence that the displayed controls execute.

## Recommended shape, pending further decisions

1. Authoring Agents prepare definitions and submit changes. Their authoring environment must not grant unrestricted access to trusted publication state.
2. Authorized review evaluates the exact submitted content. A content change invalidates its approval; routine changes may remain approval-free under the configured policy.
3. Consumer Agents and business systems use the same published service definitions and enforced data-access policy. Consumption executes a published release, not a mutable draft.
4. Consumers discover permitted services with business meaning, parameter constraints, response meaning, and data freshness. Catalog visibility does not grant execution access.
5. Invocation records identify the authorized consumer, the effective permission scope, the service version, outcome, duration, and a trace reference. Credentials and sensitive result contents should not be copied into these records by default.
6. The workbench shows actual review, publication, usage, and failures. Existing screenshots and sample results do not establish these capabilities.

These are recommendations, not claims about current behavior. API definition rollback restores service definitions, not previously changed database rows.

## Current decision frontier

Resolved on October 3, 2026: both recommended options were accepted — read-only initial consumption ([ADR-0017](../../adr/0017-initial-consumption-is-read-only.md)) and one centrally managed instance ([ADR-0018](../../adr/0018-central-instance-owns-publication.md)). The remaining choices (first real service, data source, identity provider) are tracked as open decisions in the [MVP spec](2026-10-03-governed-consumption-mvp-design.md#open-decisions). The original framing is kept below for the record.

Two independent operating decisions are ready for user selection:

- Initial consumption scope: read-only services (recommended) or both reads and database writes. Read-only makes correctness and authorization easier to validate; writes add business-action value but require execution-specific controls. This choice does not silently remove the existing CRUD product scope.
- Initial shared operating model: one centrally managed internal instance (recommended) or separate local instances. A shared instance gives users one publication and permission authority; local instances reduce initial operating overhead but leave cross-machine coordination unresolved. A shared instance does not imply microservices or multiple deployment nodes.

After those decisions, choose the first real service, supported data source, consumer identity model, publication compatibility rules, and an executable validation plan. Existing customer-balances, monthly-revenue, and stock-adjustment bundles are examples, not confirmed customer demand.

## Completion evidence required before claiming real application

- A named internal owner and a real consuming workflow.
- A published service executes against an authorized real data source with parameterized input.
- At least one business-system consumer and one Consumer Agent use that service with individually enforced permissions.
- Unauthorized data access and unauthorized publication are denied by the platform, independent of agent instructions.
- Editing a draft cannot alter the published service; changed content cannot use a previous content approval.
- Expected business results and explicit failure behavior are checked against agreed examples.
- Definition rollback and the limits of that rollback are demonstrated.
- Observed delivery effort and ongoing maintenance effort are compared with the team's current approach.

This record does not establish a production connection, a working consumer service, or a performance guarantee.
