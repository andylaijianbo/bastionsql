# SQL API allows CRUD

SQL APIs may support create, read, update, and delete operations because internal enterprise workflows need more than read-only data sharing. This increases safety requirements, so CRUD APIs must be governed through permissions, publish review, field controls, audit logs, and clear ownership instead of being treated like simple query endpoints.

## Scope update (2026-10-03)

CRUD remains the product direction, but the first executable consumption path is read-only. Write APIs stay authorable and reviewable and cannot be activated for consumption until a write execution design exists. See [ADR-0017](0017-initial-consumption-is-read-only.md).
