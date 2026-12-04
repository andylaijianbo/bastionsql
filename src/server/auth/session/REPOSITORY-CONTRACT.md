# Repository contract for sessions and one-time login flows

This document is the interface the session/login-flow foundation depends on
(review-50 item 2). The modules in `src/server/auth/session/**` and
`src/server/auth/login-flow/**` only call the methods below; they never perform
a `get`-then-`delete` sequence themselves and never assume two operations can be
combined outside the store.

The verification fixtures shipped with this change model each method as a
single synchronous critical section, i.e. one database statement or
transaction. Real stores implement the same contract in their own package;
**this change does not implement or verify any real store and makes no
cross-instance claim.**

## SessionRepository

Record shape:

```text
{
  id,                     // opaque session id, unique
  tokenHash,              // domain-separated digest of the session secret (unique)
  csrfTokenHash,          // domain-separated digest of the CSRF secret
  accountId,
  issuedAt,               // ISO-8601
  idleExpiresAt,          // ISO-8601
  absoluteExpiresAt,      // ISO-8601
  revokedAt,              // ISO-8601 | null
  consumedAt,             // ISO-8601 | null
  revision                // monotonically increasing integer
}
```

| Method | Atomicity requirement |
| --- | --- |
| `create(record)` | Insert; fails if `id` or `tokenHash` already exists. No partial write. |
| `getByTokenHash(tokenHash)` | Read-only lookup by digest. |
| `getById(id)` | Read-only lookup for administration and CSRF verification. |
| `renew({ id, expectedRevision, idleExpiresAt, csrfTokenHash, now })` | Compare-and-set: update only when `revision === expectedRevision`, the session is neither revoked nor consumed, `now < idleExpiresAt`, `now < absoluteExpiresAt` and `idleExpiresAt <= absoluteExpiresAt`. Increments `revision`. Returns the updated record or `null`. |
| `revoke({ id, at })` | Atomic revoke, idempotent; returns whether this call performed it. |
| `revokeByAccount({ accountId, at })` | Atomic bulk revoke of one account's live sessions. Returns the count. |
| `consumeOnce({ id, now })` | Atomic one-time consumption: exactly one caller wins, later callers get `null`. |
| `pruneExpired({ now, limit })` | Bounded delete of expired, revoked or consumed records, at most `limit` per call. Returns the count. |

## OneTimeStore

One record per `(kind, digest)`; `digest` is always a domain-separated HMAC of
the sensitive handle, never the handle itself.

| Method | Atomicity requirement |
| --- | --- |
| `put({ kind, digest, record, now, overwriteExpired })` | Insert; returns `{ created: false }` when a live record already exists. With `overwriteExpired: true` an expired record may be replaced. |
| `putBounded({ kind, digest, record, now, scope, maxLive, maxTotal })` | Atomic capacity reservation and insert: the live count for `scope` (and in total) is checked in the same statement as the insert, so two concurrent callers with a capacity of one cannot both succeed. Returns `{ created: false, reason }` when the capacity is reached. |
| `putBatch({ entries })` | Atomic creation of associated records: every entry is checked and inserted together, so a failed batch leaves neither an orphan record nor reserved capacity. Used for the CLI request plus its short-code index. |
| `get({ kind, digest })` | Read-only. The caller decides what an expired record means. |
| `update({ kind, digest, now, conditions, patch })` | Conditional update; `null` when the conditions do not hold, and never mutates on failure. |
| `consume({ kind, digest, now, conditions })` | Atomic one-time consumption with the same condition set; exactly one caller wins. |
| `bump({ kind, digest, now, ttlMs, max, maxBuckets, patch })` | Atomic upsert-and-count for rate limits: creates the counter at 1 when absent, increments while `attempts < max`, and reports `{ count, allowed }` without mutating once the cap is reached. `maxBuckets` bounds the number of live counters so arbitrary account ids cannot create unbounded rows. |
| `count({ kind, now })` | Number of live (unconsumed, unexpired) records of a kind. |
| `prune({ kind, now, limit })` | Bounded delete of expired or consumed records, optionally restricted to one `kind`. Returns the count. |

Supported `conditions`: `status`, `notExpired`, `attemptsBelow`, `pollsBelow`,
`pollReadyAt`, `bindingEquals`, `purposeEquals`.

**Condition evaluation happens at commit time.** A store that supports concurrent
writers must evaluate `notExpired` and the deadline comparisons against the
database/commit clock, not against a timestamp the caller captured before the
statement. A queued transaction must not be able to renew or consume something
that expired while it waited. Callers additionally re-read the clock after the
final `await` and validate the returned record again.

## Injected collaborators

| Interface | Requirement |
| --- | --- |
| Work unit (`run(work)`) | Runs `work({ repository, audit })` in one transaction: the session row and its audit event commit together or roll back together. `issue`, `renew`, `revoke` and `revokeByAccount` use it; there is no create-then-compensate path. |
| Sealer (`seal` / `open`) | Reversible encryption for values the server must recover (the PKCE verifier). PKCE is refused when no sealer is injected; a one-way digest is never used as recoverable storage. |
| Trusted session reader (`resolve` / `getActive`) | Maps a client-supplied session token to the current authenticated actor. CLI approval and claim use it instead of trusting any actor object supplied by the caller. |
| Accounts reader (`get`) | Returns the current account; approval and claim reject a disabled or missing account. |

## Sealer bounds

`seal` accepts a non-empty string of at most 4096 bytes; `open` accepts an
envelope of at most 8192 bytes in the strict `v1.<iv>.<tag>.<ciphertext>`
base64url form with a 12-byte IV and a 16-byte tag. Every malformed envelope,
size violation or authentication failure is `AUTH_SESSION_SEAL_INVALID`; the
underlying crypto error and the input value are never surfaced.

## Operation deadlines

Every public call owns **one absolute deadline** (`operationTimeoutMs`, default
15s) that covers all of its reads, work-unit queue waits, retries, audit steps
and processing. Each dependency call consumes the remaining budget of that same
deadline, so a sequence of individually fast calls can never multiply the
configured timeout, a retry loop cannot extend it, and a nested call does not
get a fresh budget. Concurrent operations create independent deadlines.

A stalled repository, work unit, account reader or session reader fails the
operation with `AUTH_SESSION_TIMEOUT`. A timeout is a stable error and is never
re-labelled as `AUTH_SESSION_STORE_FAILURE`; the caller stops the flow instead of
continuing to issue or renew a session after the deadline.

Real stores still have to enforce their own statement/transaction cancellation
when they are integrated; the injected-clock fixtures used by these tests
verify the boundary ordering, not database-level cancellation.

## Kinds used by this package

| Kind | Handle | Payload |
| --- | --- | --- |
| `oauth-state` | OAuth `state` | provider, tenant, redirect, client binding, purpose, expiry, optional PKCE verifier |
| `auth-code` | authorization `code` | provider, tenant, expiry |
| `cli-request` | CLI request secret | client binding, status, polls, next poll time, approver, expiry |
| `cli-user-code` | short human code | pointer to the request digest, expiry |
| `cli-approve-attempts` | approver account | attempt counter, expiry |

## Caller rules

- The digest key is injected once at construction; nothing reads `process.env`.
- Sensitive handles are only passed to the store after HMAC digesting and never
  appear in errors, logs or returned records.
- A store failure is propagated as `AUTH_SESSION_STORE_FAILURE`; the caller must
  not report success or leave a half-finished flow.
