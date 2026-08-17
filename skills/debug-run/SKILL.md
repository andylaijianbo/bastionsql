---
name: debug-run
description: Use when executing a Debug Run or checking field permissions. Lock is not required. Denied fields error only when named with --field.
---

# Debug Run

Use when executing a Debug Run or checking field permissions.

## Protocol

1. Lock is not required.
2. `dataapi api debug <id> --param ...` to preview allowed columns.
3. To assert a field is denied: `dataapi api debug <id> --field <deniedName>`. Expect `SQLAPI_FIELD_DENIED`. Without `--field`, Denied columns are omitted from rows.
4. If Blocked / `SQLAPI_VALIDATION_FAILED`, switch to `author-sql-api`. Do not invent a successful payload.

```
dataapi api debug <id> [--param k=v] [--field name]
```

`--param` and `--field` may be repeated. `debug` never writes `head.json`. If the caller is not the lock holder, results may include a `details.lock` warning but still return.

## Edit Lock

Debug Run is read-only. Do not acquire a lock only to debug. If the definition is Blocked, switch to `author-sql-api` (acquire → edit Definition Files → validate) instead of forcing a successful debug.

- Not required: list, show, diff, validate, debug, approve, request-changes.
- Required: author-side writes (`save`, `submit`, `schedule`, `publish`, `rollback`).
- `debug` against an invalid definition is Blocked + `SQLAPI_VALIDATION_FAILED`. That is not a lock error.

## Error codes

| Code | When |
|---|---|
| `SQLAPI_LOCK_HELD` | Another actor holds an unexpired Edit Lock (mutating calls only) |
| `SQLAPI_LOCK_REQUIRED` | Mutating call without a lock held by the caller |
| `SQLAPI_LOCK_STALE` | Caller does not hold a valid lock and on-disk hash ≠ `head.json` |
| `SQLAPI_VALIDATION_FAILED` | Definition fails current validate rules; Debug Run is Blocked |
| `SQLAPI_FIELD_DENIED` | `debug` was called with a Denied name in `--field` |
| `SQLAPI_PUBLISH_NEEDS_APPROVAL` | High-risk publish without approval |

`SQLAPI_FIELD_DENIED` is the expected outcome when asserting a Denied field by name. Without `--field`, omit Denied columns and treat the run as success if validation passed.
