# Risk derives from parsed SQL

The statement type, referenced tables, parameter usage, and WHERE presence come from parsing `query.sql` with a dialect-aware SQL parser, not from the declared `operation` field or regular expressions. The declared `operation` becomes a claim that validation checks against the parsed result; a mismatch fails validation.

Rules:

- Exactly one statement per SQL API.
- SQL that cannot be parsed for the bound data source's dialect is blocked, not treated as low risk.
- Every `:name` placeholder must be declared in `params.yaml`; every declared parameter must be used. Parameters are always bound, never interpolated.
- Data-modifying statements, including data-modifying CTEs, are classified as writes (and blocked for consumption under ADR-0017).

## Scope

This refines ADR-0004 and ADR-0011: their risk rules now evaluate parsed facts. It replaces `computeRisk`'s use of `api.operation`.

## Consequences

Parsing is classification, not enforcement. Runtime protection still comes from read-only transactions, statement timeouts, row limits, and least-privilege platform accounts.
