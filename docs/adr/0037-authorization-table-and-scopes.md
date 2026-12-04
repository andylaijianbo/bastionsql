# ADR-0037: One Authorization Table and the Scope of api-admin

## Context

Review-18 requires a single `authorize(actor, action, resource)` entry point
instead of role checks scattered across routes, and review-207 states that if
`api-admin` really is a global scope, that must be an explicit decision with a
contract rather than something a UI label implies.

## Decision

1. `src/server/authorization/index.js` declares every action with the roles that
   may perform it and its scope: `global`, `team` or `self`.
2. `authorize()` fails closed. An unknown action, an actor without an id, an
   actor with **zero roles**, a team-scoped action whose resource team is
   unknown, or an actor whose team differs from the resource team are all denied
   with a stable reason code.
3. `platform-admin` and `api-admin` are **global** scopes:
   - `platform-admin` administers the deployment (accounts, keys, jobs,
     settings, audit, notifications, data sources).
   - `api-admin` administers API assets and data sources across teams, but does
     NOT gain operational/secret surfaces (keys, job coordination internals,
     metrics tokens). It cannot rotate keys and cannot read the audit chain.
   - `auditor` is read-only: audit, settings, jobs, health and metrics reads,
     and no write action in the table.
4. `developer-owner` and `reviewer` are **team** scopes: they only act on
   resources whose `team` equals their own team. A developer cannot approve, and
   a reviewer cannot propose.
5. Environment is carried on the resource, not inferred. A team-scoped action
   never crosses environments because the environment is part of the resource
   that the caller must already be authorized for.

## Contract

`describeActions()` returns the table (`action`, `roles`, `scope`). The table is
the documentation; UI labels derive their descriptions from it rather than
inventing capability text.

## Consequences

- A zero-role account (for example a just-in-time directory user with no mapped
  group) authenticates but is denied every action.
- Adding a capability means adding a table entry; a route that checks roles
  inline is a defect the review can point at directly.
