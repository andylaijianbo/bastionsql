# ADR-0031: Versioned Approval Policy Files and Change Impact Analysis

## Context

ADR-0004 makes publication review configurable and ADR-0019 binds an approval to
exact definition content. Today the approval rules are hard-coded in
`src/kernel/risk.js` (R1..R6). Review-06 requires a versioned policy *file* with
a strict schema, stable rule ids, required role/count, and read-only settings
that expose the effective policy version and hash. The same review requires an
accurate change impact analysis before activation, and it forbids any arbitrary
expression evaluation in the policy.

The independent module `src/server/governance/**` was prepared for this review.
It is a pure module: it is not wired into the server, publication service,
store, HTTP, or CLI yet. G0/G1/G3 acceptance and the integration review are
separate steps; the requirements below only cover the module and its tests.

## Decision

1. **The built-in rules stay the default.** R1..R6 keep their current meaning
   (`src/kernel/risk.js`): R1 Block, R2 reviewer, R3 api-admin, R4/R5
   platform-admin, R6 Warning. With no policy file loaded, each approval rule
   still requires exactly one approver with the role the kernel already uses.
   Loading no file must not change the current behaviour.

2. **A policy file is a strict override/extension list, not an expression
   language.** `version` and `rules` are the only top-level keys. Each rule has
   `id`, optional `appliesTo`, optional `outcome`, optional `requiredRole`,
   optional `requiredCount`, and optional `environment`. Unknown keys, unknown
   or out-of-scope roles, duplicate rule ids, invalid environments, unknown
   `appliesTo`, and out-of-range counts are rejected at load time. No JavaScript
   or string expression is ever evaluated.

3. **Enterprise scenarios are explicit configuration.** A rule whose id is not
   a built-in id must declare `appliesTo` pointing at a built-in detection id
   and may only add approvals (`outcome: Approval`). Extra approver counts and
   extra scenarios are therefore visible in the file; the code does not invent
   any enterprise control, approver count, or approval chain.

4. **Policy files cannot disable enforced safety or lower the approver floor.**
   A policy rule may not weaken a built-in outcome (for example turning R1 from
   Block into Passed), a non-approval rule may not require an approver or a
   count, and an approval rule may not drop below one approver. A built-in
   approval rule must keep its built-in approver role (R2 reviewer, R3
   api-admin, R4/R5 platform-admin); only the required count may be raised.
   Unknown keys that look like safety switches (`allowWrite`,
   `exposeDeniedFields`, and similar) are rejected as unknown keys. Write SQL
   stays blocked and Denied fields stay filtered by the kernel and execution
   path regardless of the policy file.

5. **The effective policy has a stable identity.** The loaded policy exposes
   `version`, `source`, an effective `rules` list (built-in defaults merged with
   the file's overrides and extensions, sorted by id), and a canonical
   `sha256:` hash over `{version, rules}`. Rule order, key order, and
   environment order do not change the hash. Settings and approvals record this
   hash so a policy change makes earlier approvals stale.

6. **Approval verification is a pure interface with a trusted current-actor
   snapshot.** `verifyApprovals` takes the candidate, the active release, real
   access bindings, the loaded policy, the environment, recorded approvals, and
   a synchronous current-actor snapshot. It fails closed: a missing snapshot, a
   deleted account, an unknown status, or a missing role rejects that approval.
   It never falls back to roles, team, or status recorded on the historical
   approval, and it rejects a Promise-returning resolver. Each approval must be
   explicitly bound to the same candidate id, definition hash, policy hash,
   environment, and base release; a missing decision or reviewer id does not
   count. The proposer can never approve their own candidate, and a candidate
   without an id, proposer, definition hash, environment, or policy hash cannot
   be satisfied. For team scope, only a platform-admin is global; an api-admin
   must be in the owning team, and a missing candidate or reviewer team is
   rejected rather than treated as equal. Per-rule counts still need distinct
   actors. The result is a frozen summary of requirements, reasons, and
   rejected/accepted approvals; it does not activate anything.

7. **Impact analysis reads the real definition and bindings.** `analyzeImpact`
   reports field additions/removals, type and permission changes, newly exposed
   Denied fields, new or removed sensitive fields, parameter changes, route
   method/path changes, data source and limit changes, table changes, the base
   release and environment, and the real consumers and bindings that are
   affected. Limit values, binding records, and consumer records are rebuilt
   through explicit allow-lists of scalar fields, so the returned graph never
   aliases a caller object (freezing the result cannot freeze the caller's
   input) and `tokenHash`, connection strings, passwords, `options`, and other
   secrets never appear in the output. A binding without an environment is not
   treated as matching every environment; the historical default is a future
   migration concern.

8. **Inputs and outputs are immutable.** Loading a policy never mutates the
   caller's raw object, verification never mutates the approvals array, analysis
   never mutates the definition or binding records, and every returned object
   graph is deep-frozen.

9. **File and YAML extremes are bounded.** The loader rejects files larger than
   256 KiB, YAML aliases (including recursive aliases), multiple documents,
   excessive nesting, non-object documents, and path errors (missing files,
   directories, unreadable paths) before schema validation.

## Consequences

- The policy file gives operators a versioned, reviewable description of who
  must approve what, while the default stays exactly as safe as the current
  hard-coded rules.
- Activation, settings display, and environment selection still need an
  integration review before the module is used by the running service. This ADR
  does not claim that any end-to-end approval flow is live.
- Because the module reuses the kernel risk evaluation for detection, adding
  new *detection* rules still means changing the kernel; the policy file can
  only change approval requirements for existing detections. That keeps the
  policy declarative.
- The canonical hash is part of the recorded approval identity, so changing the
  policy invalidates earlier approvals instead of silently reusing them.
