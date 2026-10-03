---
name: publish-review
description: Use when submitting review, publishing, or rolling back. Author-side actions need the Edit Lock. High risk must be approved before publish.
---

# Publish Review

Use when submitting review, publishing, or rolling back.

## Protocol

1. Author-side actions in Workspaces prepare changes and submit with `dataapi api propose <id>`.
2. Proposing creates an immutable Candidate on Studio Server bound to the definition hash (ADR-0018).
3. Reviewer `approve` / `request-changes` requires an authorized reviewer who is NOT the proposer (ADR-0019).
4. Developer Owners activate approved or approval-free candidates with `activate`.
5. Rollback re-points the Active Release without overwriting Workspace definition files (ADR-0020).

```
dataapi api propose <id>
dataapi candidate list
dataapi candidate show <cid>
dataapi api approve <cid>
dataapi api request-changes <cid>
dataapi api activate <cid>
dataapi api rollback <id> [--to N]
```

If this session continues from `author-sql-api`, keep the existing lock. Do not release between authoring and publish.

High risk is UPDATE or DELETE. Those publishes need `approve` first. Medium/Low may publish without approval.

`rollback` without `--to` restores the previous published snapshot. Never-published or no matching snapshot is not a reason to invent files.

## Edit Lock

One exclusive leased lock per SQL API.

- Author-side (`submit`, `schedule`, `publish`, `rollback`) fail without the caller's lock: `SQLAPI_LOCK_REQUIRED` if disk matches `head.json`, `SQLAPI_LOCK_STALE` if Definition Files drifted while unlocked, `SQLAPI_LOCK_HELD` if another actor holds it.
- Reviewer `approve` / `request-changes` do not take the author's lock and must not edit `api.yaml`, `query.sql`, `params.yaml`, `fields.yaml`, or `.state/`.
- Release when the whole authoring-and-publish session ends, not after a single command.
- `lock break` is not the daily path.

Actor defaults come from `studio.yaml`. Override with `--actor` or `DATAAPI_ACTOR`.

## Error codes

| Code | When |
|---|---|
| `SQLAPI_LOCK_HELD` | Another actor holds an unexpired Edit Lock |
| `SQLAPI_LOCK_REQUIRED` | Mutating call without a lock held by the caller |
| `SQLAPI_LOCK_STALE` | Caller does not hold a valid lock and on-disk hash ≠ `head.json` |
| `SQLAPI_VALIDATION_FAILED` | Definition fails current validate rules |
| `SQLAPI_FIELD_DENIED` | `debug` was called with a Denied name in `--field` |
| `SQLAPI_PUBLISH_NEEDS_APPROVAL` | High-risk publish without approval |

On `SQLAPI_PUBLISH_NEEDS_APPROVAL`, stop. Have a reviewer `approve`, then `publish` once. Do not retry publish until approved. Do not invent a successful payload.
