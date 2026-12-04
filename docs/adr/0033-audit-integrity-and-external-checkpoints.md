# ADR-0033: Audit Chain Integrity and Trusted External Checkpoints

## Context

Review 07 requires a tamper-evident audit chain: canonical serialization,
`prevHash`/sequence linking, HMAC or signatures, a stable key version, and
checkpoints exported to an independent location. It also requires honesty about
what integrity can be proven: a head stored in the same mutable database is not
external evidence, and old audit imported without proof must be marked as an
explicit migration start.

The independent module `src/server/operations/audit-chain.js` prepares this. It
is not wired into the store; multi-instance append transactions and retention
execution belong to a later review.

## Decision

1. **Canonical JSON is strict and budgeted.** The same object hashes the same
   regardless of key order. Cyclic values, `NaN`, infinities, `BigInt`,
   `undefined`, functions, symbols, sparse arrays, symbol-keyed properties,
   accessor properties, non-plain objects, and dangerous keys (`__proto__`,
   `constructor`, `prototype`) are rejected. Depth, node count, and output bytes
   all have explicit budgets, and accessors are never invoked.

2. **Audit bodies are built from an explicit field allowlist.** Each event kind
   has a named allowlist of scalar fields with type and length limits. Raw
   `message`, `hint`, `error`, `sql`, `params`, `token`, and `connection` values
   are never copied, even when a secret is stored under an ordinary key name.
   Stable `code` values are validated rather than accepting arbitrary error
   text, and redaction happens before hashing or HMAC.

3. **The chain links sequence, previous hash, body hash, and HMAC.** Each event
   carries `sequence`, `prevHash`, `bodyHash`, `hmac`, `keyVersion`, and time.
   Verification detects changed bodies, changed HMACs, broken links, gaps,
   replayed events, and unknown key versions. Verification is bounded by
   `maxEvents`, `maxBytes`, and an optional duration, and never mutates or
   freezes the caller's events.

4. **A checkpoint is signed and binds its boundary.** A checkpoint binds
   sequence, head hash, count, time, key version, policy version, and migration
   flag under an HMAC. `createCheckpoint` refuses to sign a chain that does not
   verify, so a checkpoint cannot vouch for a broken chain.

5. **Verification states its boundary.** With no external checkpoint, the result
   reports `source: "none"` and cannot prove a whole-database rewrite or a tail
   deletion. With a verified checkpoint, the suffix after the checkpoint is
   covered and prior events are outside the boundary. A tail deletion is only
   provable against a *signed* expected head; an unsigned caller-supplied head
   is rejected as `untrustedHead` and never presented as external evidence.

6. **Retention only prunes inside a verified, signed interval, and it continues
   from a signed boundary.** `planRetention` verifies an optional trusted start
   boundary and the end checkpoint, then re-verifies the whole interval between
   them up to the signed head before returning a plan. Tampered, deleted,
   reordered, wrong-key, or forged-tail chains produce no plan and a stable
   error. The plan's boundary is itself a signed checkpoint, so the next pass
   can verify "retained chain plus new events" from it; an unsigned boundary is
   rejected, and a signed boundary cannot re-authorize an already pruned range
   (the second call returns a zero-prune plan). Pruning never goes past the
   signed checkpoint, and deletion must only happen after the boundary has been
   stored outside the audit database.

7. **Migration is explicit.** `createMigrationBoundary` records a signed start
   marker for imported legacy audit without claiming the old data is
   tamper-proof. Verification from a migration boundary reports
   `source: "migration"`.

8. **Streaming verification is real and time-bounded.** `verifyChainStream`
   consumes a sync or async iterable event by event with the same budgets plus
   an absolute deadline (default and maximum are fixed, and a bad deadline is
   rejected). Each `next()` is raced against the remaining deadline and an
   optional caller abort signal, so an iterator whose `next()` never settles
   still returns a stable `timeout` (or `aborted`) result. Exit calls
   `iterator.return()` with its own bounded wait, so a `return()` that never
   settles cannot hang the verifier; an unresolved third-party promise cannot be
   forcibly destroyed, but it is abandoned after the bound and a late event is
   never accepted. Source failures are stable `source` results that do not echo
   the upstream message. Unknown event kinds share one default field set instead
   of growing a per-kind cache.

## Consequences

- Store integration must make the sequence append and the business transaction
  commit or roll back together, and must protect the HMAC key from the audit
  rows themselves. That is a separate review.
- Retention must be executed through the controlled path that applies this
  plan; ordinary `UPDATE`/`DELETE` continues to be rejected.
- The checkpoint storage location, retention period, and SIEM export are
  enterprise decisions and are intentionally not fixed here.
