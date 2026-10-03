# Field permission in first version

Field-level permission is part of the first version because SQL APIs are used by both people and systems, and different consumers may be allowed to see different response fields. The permission model must support combinations of consumer identity, role, department, system, and API policy. Deferring this would make early APIs harder to govern and risk incompatible redesign later.

## Scope update (2026-10-03)

First delivery enforces field permission per consumer through Access Bindings on every call; `fields.yaml` flags set the API's maximum exposure. Department- and role-based rules are deferred. See [ADR-0022](0022-consumer-identity-and-access-bindings.md).
