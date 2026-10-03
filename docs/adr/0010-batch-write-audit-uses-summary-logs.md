# Batch write audit uses summary logs

Batch create, update, and delete operations are audited with summary logs rather than complete before-and-after row copies. The audit must capture API, actor, consumer, SQL template, bound parameters, data source, affected row count, batch ID, trace ID, approval reference, timing, and risk checks so large writes stay traceable without creating excessive storage and performance cost.

## Scope update (2026-10-03)

Deferred with write consumption ([ADR-0017](0017-initial-consumption-is-read-only.md)). Read consumption is audited through Invocation Records ([ADR-0023](0023-http-and-mcp-share-one-execution-path.md)).
