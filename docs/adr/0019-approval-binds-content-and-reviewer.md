# Approval binds to content and an authorized reviewer

An approval is a record of who approved which exact definition content, not a boolean on the API. Each Approval Record stores the candidate's definition hash, the reviewer identity, the reviewer's authorizing role, the matched risk rules, and the time. Activation succeeds only when every approval required by policy references the hash being activated.

Rules:

- Any change to Definition Files produces a new hash; earlier approvals do not carry over.
- The proposer of a candidate cannot approve it.
- The reviewer must hold the role the matched risk rule requires (reviewer, API Administrator, or platform admin).
- Approval-free changes (ADR-0004 default) still create a candidate and a release with the same hash discipline; they just need zero Approval Records.

## Scope

This refines ADR-0004 without changing its default: routine changes remain approval-free. It replaces the `approved` flag in `review.json`, which currently survives later edits.

## Consequences

The current Kernel must stop carrying `approved` across `saveDefinition`. Review screens show the hash and diff that were actually approved, so reviewers and auditors can tell exactly what a signature covered.
