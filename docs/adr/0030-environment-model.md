# ADR-0030: Environment as a First-Class Dimension (dev/test/prod)

## Context

The single-active-release pointer (`apis.active_release_no`) was the only way a
release became reachable, and every candidate, approval, binding, data source
and invocation implicitly belonged to "the" production API. Review-06 §1
requires `dev`/`test`/`prod` to be explicit everywhere, with approvals and
data sources scoped to one environment, and with a documented legacy migration
for data written before the dimension existed.

## Decision

1. `dev`, `test` and `prod` are the only allowed environments. The allowed set
   is defined once (`ENVIRONMENTS` in `src/server/publication/index.js`) and
   re-exported through the shared governance helpers.
2. Every candidate, approval, release, activation record, access binding, data
   source and invocation carries an `environment`. A missing value on legacy
   rows is read as `prod` — the documented migration default — and never as
   whichever environment happens to be convenient.
3. The active pointer becomes a per-environment map
   (`apis.data.activeReleases = {dev, test, prod}`). `active_release_no`
   remains as the **prod** pointer so existing readers keep working; it is no
   longer the only pointer. `releases.getActive(apiId, environment)` resolves
   one environment and never falls back to another.
4. Approval and activation are bound to one environment: a `dev` approval can
   never activate a `prod` candidate, and an approval recorded for another
   environment is treated as absent.
5. HTTP selects the environment from the fixed route (`/svc/...` is prod,
   `/svc/{environment}/...` is explicit). A caller's body or query string can
   never promote a request into another environment.
6. A data source belongs to exactly one environment. Registering a shared
   business database in two environments means registering two data sources
   with their own credentials and allow-list entries; moving an existing data
   source between environments is refused.
7. A rollback only moves the pointer of the release's own environment. Writing
   a `dev` release into the `prod` pointer (or the reverse) is refused.
8. Global roles (`platform-admin`, `api-admin`) do not skip the production
   approval requirement; they widen the resource scope, not the policy.

## Consequences

- Routing, storage, migration and governance all key off the same environment
  value, so a cross-environment reference is a validation error rather than a
  silent promotion.
- The release history of an API is shared across environments (release numbers
  are never reused), while the active pointer is per environment.
- Tests that assert environment isolation must use the real Store and the real
  HTTP entry (`/svc/{environment}`) rather than a mock adapter.

## Related

- ADR-0026 (PostgreSQL as the production store)
- ADR-0031 (versioned approval policy)
- Review-06 §1 (multi-environment, governance and data sources)
