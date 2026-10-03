# AI agents are both authors and consumers

DataAPI Studio will serve internal teams first and support external AI agents as both Authoring Agents and Consumer Agents. We retain the governed SQL API workbench and its file-based authoring path, and add consumption of published services as a distinct product responsibility; authoring, approval, and data access rights must remain separate. This extends the current foundation instead of making authoring efficiency the sole value proposition or changing the product into a general conversational analytics assistant.

## Scope

This decision extends ADR-0014 without replacing Definition Files or the shared Studio Kernel. The August 16 design's exclusion of an agent-facing interface continues to describe the existing authoring path; it is no longer a product-wide exclusion of future consumption interfaces. No consumption protocol, deployment model, database driver, or initial operation scope is selected by this decision.

## Consequences

Current CLI authoring, sample Debug Runs, and stored publish snapshots do not constitute a working consumer service. Consumption needs its own execution and authorization boundaries; an agent's instructions cannot serve as enforcement. Internal-first is a validation priority, not evidence that an internal customer or production data source has been identified.

## Scope update (2026-10-03)

Follow-up decisions: read-only first consumption ([ADR-0017](0017-initial-consumption-is-read-only.md)), central publication authority ([ADR-0018](0018-central-instance-owns-publication.md)), per-consumer bindings ([ADR-0022](0022-consumer-identity-and-access-bindings.md)), and HTTP plus MCP over one execution path ([ADR-0023](0023-http-and-mcp-share-one-execution-path.md)).
