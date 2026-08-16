# Batch write audit uses summary logs

Batch create, update, and delete operations are audited with summary logs rather than complete before-and-after row copies. The audit must capture API, actor, consumer, SQL template, bound parameters, data source, affected row count, batch ID, trace ID, approval reference, timing, and risk checks so large writes stay traceable without creating excessive storage and performance cost.
