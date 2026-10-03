# Runtime governance defaults

DataAPI Studio defaults to developer speed with explicit risk controls. CRUD publishing does not require approval by default, but risk rules can warn, require approval, or block unsafe cases.

Field permission conflicts are validation problems and must be shown before publish. API access requests are approved by the API Administrator and must support both people and system roles.

UPDATE and DELETE must distinguish single-row writes from batch writes. Single-row writes can run without approval when a stable key is present. Batch writes require impact estimation. Batch UPDATE or DELETE affecting 1,000 rows or fewer can run without approval by default, but must show a warning and write batch audit. Batch UPDATE or DELETE affecting more than 1,000 rows requires approval. Unknown affected-row scope, UPDATE without a WHERE clause, and DELETE without a WHERE clause are blocked.

Python post-processing should default to internal-network-only execution, explicit package versions, 3 second synchronous timeout, 10 second maximum timeout unless approved, 512 MB memory, 1 CPU core, isolated temporary file access, blocked external internet access, and no direct database writes in the first version.

## Scope update (2026-10-03)

Write and Python runtime rules are deferred for the first delivery ([ADR-0017](0017-initial-consumption-is-read-only.md)). Risk evaluation uses parsed SQL ([ADR-0021](0021-risk-derives-from-parsed-sql.md)).
