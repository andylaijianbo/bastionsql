# Releases are immutable; consumers run releases only

A release is an immutable, numbered copy of a candidate's Definition Files plus its hash, risk result, and Approval Records. Each SQL API has at most one Active Release. Consumers, HTTP routes, and MCP tools always execute the Active Release, never a draft or candidate.

Rollback re-points the Active Release to an earlier release. It does not rewrite Definition Files in any Workspace and does not restore database rows. Re-activating an earlier release whose required approvals are still recorded needs no new approval; if policy has since changed, the release is re-evaluated against current policy first.

## Scope

This replaces the current behaviour where `publish` copies files into `.state/versions/` while the live Definition Files keep changing, and `rollback` overwrites the author's working files.

## Consequences

Editing a draft can no longer alter what consumers receive. Every invocation can name the exact release it executed. Release storage lives in the Studio Server (ADR-0018), not in Workspace `.state/`.
