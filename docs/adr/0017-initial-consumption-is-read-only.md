# Initial consumption is read-only

The first executable consumption path serves read-only SQL APIs. A release may be activated for consumption only when SQL analysis proves it is a single read statement (ADR-0021). Read-only makes business correctness, authorization, and audit verifiable with one real consumer before write semantics are added.

## Scope

This narrows the first delivery, not the product. ADR-0002 (CRUD), ADR-0010 (batch write audit), and the write rules in ADR-0011 remain the product direction; they are deferred until a write-specific execution design exists (impact estimation, single-row key proof, batch threshold, write audit). Existing write bundles such as `stock-adjustment` stay authorable and reviewable but cannot be activated for consumption.

## Consequences

The release activation path must reject write statements with an explicit error code rather than silently running them. Defence in depth does not rely on the parser alone: execution uses a read-only transaction and a platform data source account granted read privileges only (ADR-0006).
