# Consumer identity and access bindings are enforced per call

Every consumption call authenticates a consumer: a person, a System Role, or a Consumer Agent. Execution is allowed only through an Access Binding approved by the API Administrator, which names the consumer, the SQL API, the allowed fields, environment, rate limit, and optional expiry. Field permission is evaluated against that binding on every call.

Rules:

- No binding, expired binding, or revoked credential: the call fails with an explicit error; nothing runs.
- Explicitly requesting a field outside the binding fails with `SQLAPI_FIELD_DENIED`. When no fields are requested, the response contains the allowed fields and lists omitted field names in response metadata, so omission is never silent.
- A Consumer Agent is its own consumer identity with its own bindings. It does not inherit the authoring or approval rights of the person who configured it (ADR-0016).
- Catalog visibility does not grant execution.

## Scope

This makes ADR-0005 executable at runtime. Identity follows ADR-0012: enterprise IAM/SSO when available; otherwise platform-issued credentials as the migratable MVP fallback. Uniform `Allowed`/`Denied` flags in `fields.yaml` become the API's maximum exposure; bindings narrow it per consumer. Department- and role-based rules beyond per-consumer bindings are deferred.

## Consequences

Credentials are stored hashed and shown once at issue. The local `x-dataapi-actor` header is never accepted as identity on the Studio Server.
