---
name: author-sql-api
description: Use when creating or changing a SQL API. Acquire the Edit Lock, edit Definition Files only, validate, then release or hand off to publish-review.
---

# Author a SQL API

Use when creating or changing a SQL API.

Work from the Workspace root. The Kernel is the only writer of `.state/`. Edit Definition Files with a text editor; run lifecycle actions with `dataapi`.

## Protocol

1. `dataapi lock acquire <id>` (or `api init` for a new one).
2. Edit only `api.yaml`, `query.sql`, `params.yaml`, `fields.yaml`.
3. Never edit `.state/`.
4. `dataapi api validate <id>` (passing validate as holder updates `head.json`).
5. Optional `dataapi api save <id>` if they want to accept files without re-validating.
6. Keep the lock until the whole authoring-and-publish session ends, then `lock release` unless handing off to `publish-review`.

```
dataapi lock acquire <id>
dataapi api init [--name --path --method --operation --id]
dataapi api validate <id>
dataapi api save <id>
dataapi lock release <id>
```

`api init` is `createApi`. After init the caller holds the Edit Lock. Definition Files live at `apis/<id>/`.

## Edit Lock

One exclusive leased lock per SQL API, shared by CLI and the workbench. Acquire before edits. Release when the whole authoring-and-publish session ends, not after a single command.

- Required for Kernel writes of Definition Files and for author-side lifecycle (`submit`, `schedule`, `publish`, `rollback`).
- Not required for list, show, diff, validate, debug, approve, or request-changes.
- Same-actor acquire renews the lease. Another actor holding an unexpired lock is `SQLAPI_LOCK_HELD`.
- Holder `validate` / `save` accept current disk bytes into `head.json`. `debug` and `renew` do not write `head.json`.
- Editing files and releasing without a passing holder `validate` or `save` leaves disk ≠ `head.json`. The next mutate is `SQLAPI_LOCK_STALE`. After acquire → edit → passing holder validate/save → release, the next unlocked mutate is `SQLAPI_LOCK_REQUIRED`.

Actor defaults come from `studio.yaml`. Override with `--actor` or `DATAAPI_ACTOR`.

## Error codes

| Code | When |
|---|---|
| `SQLAPI_LOCK_HELD` | Another actor holds an unexpired Edit Lock |
| `SQLAPI_LOCK_REQUIRED` | Mutating call without a lock held by the caller (disk hash still equals `head.json`) |
| `SQLAPI_LOCK_STALE` | Caller does not hold a valid lock and on-disk hash ≠ `head.json` |
| `SQLAPI_VALIDATION_FAILED` | Definition fails current validate rules |
| `SQLAPI_FIELD_DENIED` | `debug` was called with a Denied name in `--field` |
| `SQLAPI_PUBLISH_NEEDS_APPROVAL` | High-risk publish without approval |

Lock errors include holder and `expiresAt` in `details`. Do not invent a successful payload. Fix the definition or wait for / acquire the lock, then retry.
