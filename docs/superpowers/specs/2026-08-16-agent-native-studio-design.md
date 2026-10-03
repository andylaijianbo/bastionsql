# Agent-native DataAPI Studio

Scope update (2026-10-03): [ADR-0016](../../adr/0016-ai-authoring-and-consumption.md) adds Consumer Agents alongside Authoring Agents. This document remains the authoring design; its exclusion of an agent-facing interface does not prohibit a separately designed consumption interface. Consumption protocol and operating scope remain undecided.

DataAPI Studio stays a governed SQL API workbench. It stops being a single-page memory demo. A Workspace on disk is the source of truth. One Studio Kernel applies every governance rule. People keep the existing workbench. External coding agents create and change SQL APIs by editing Definition Files and running a CLI. Skills teach that path. Each SQL API has an Edit Lock so two actors cannot mutate the same definition at once.

This spec is the approved design for that change. Implementation planning should follow this document, not the in-memory `Store` in `app.js`.

## Goals

- External coding agents (Cursor, Claude Code, Grok, and the like) are first-class authors of SQL APIs.
- Humans keep create/edit/debug/publish in the current workbench.
- CLI covers the full SQL API lifecycle that the workbench can perform: create, edit, validate, Debug Run, submit review, approve, request changes, schedule, publish, rollback, diff, lock.
- Catalog browsing, consumer views, package registry, error-code pages, and other watch surfaces stay Web-primary. CLI only needs read queries for APIs themselves (`list`, `show`, `diff`).
- Governance rules live in one place. CLI and Web cannot diverge on validation, field permission, risk, or publish policy.
- Two people (or a person and an agent) cannot mutate the same SQL API in the same Workspace at the same time.

## Non-goals

- No in-product conversational agent.
- No public JSON API intended for agents. Local HTTP exists only so the workbench can call the Kernel. Skills must not document those routes.
- No second Kernel in the browser.
- No write CLI for governance screens (package registry, CRUD policy matrix, error-code catalog).
- No distributed lock across separate git clones. Edit Lock is Workspace-local.
- Opening `index.html` via `file://` is no longer a supported way to run the studio.

## Key decisions

1. **Files are the truth; CLI performs actions.** An SQL API is an API Bundle on disk. Agents edit Definition Files. The Kernel reads those files and writes lifecycle state. Chosen over a platform-object CRUD CLI so agents can use their existing file tools.
2. **One Node Kernel, two write adapters.** CLI calls the Kernel in-process. `dataapi serve` exposes the same Kernel to the existing workbench over local HTTP. Chosen over an isomorphic browser/Node Kernel because a Workspace on disk already requires a Node process, and two runtimes would fork rules again.
3. **Skills wrap CLI and files only.** Skills never tell an agent to call HTTP or to edit `.state/`.
4. **Edit Lock is exclusive and leased.** The Kernel owns the lock. Authoring writes and author-side lifecycle writes require it. Reviewer approve/request-changes and read-only Debug Run do not. Chosen over optimistic-only concurrency because the user requirement is "cannot be modified by more than one person at the same time."
5. **ADR-0001 still holds for humans.** The workbench remains the human daily surface. This design adds an agent surface; it does not replace the workbench with a script IDE.

Related ADRs: `0014-workspace-files-and-studio-kernel.md`, `0015-edit-lock-is-exclusive-lease.md`.

## Architecture

```
Definition Files  -->  Studio Kernel  -->  .state/
       ^                    ^
       |                    |
  agent / human        CLI (in-process)
  text editors         dataapi serve (local HTTP) --> workbench
```

- **Workspace:** on-disk root. Default is the current working directory. Overridable with `--workspace`.
- **Studio Kernel:** the only module that may apply governance, acquire locks, or write `.state/`. Node-only. The test surface.
- **CLI adapter:** `dataapi`. Process-in Kernel. Primary agent interface.
- **Serve adapter:** static workbench plus thin HTTP routes that map 1:1 onto Kernel operations. Primary human interface.
- **Skills:** three project skills that describe files + CLI. Not a runtime.

The Kernel accepts a Workspace path and an actor. It does not know about HTTP, DOM, or skill files.

## Workspace layout

```
studio.yaml
apis/
  customer-balances/
    api.yaml
    query.sql
    params.yaml
    fields.yaml
    .state/
      lock.json
      head.json
      review.json
      audit.jsonl
      versions/
        v3.yaml
        v3.sql
skills/
  author-sql-api/SKILL.md
  debug-run/SKILL.md
  publish-review/SKILL.md
src/
  kernel/
  cli/
  serve/
```

Existing demo APIs (`获取客户余额`, `月度收入`, `库存调整`) migrate into three API Bundles. `initialApis` in `app.js` is deleted.

### `studio.yaml`

```yaml
actor: local-dev
lockTtlMinutes: 30
env: Dev
```

`actor` is the default Lock Holder id for this Workspace. CLI and serve both read it. Override with `DATAAPI_ACTOR` or `--actor`. Two sessions with the same actor are the same Lock Holder (a person using Web and CLI together is allowed). A different actor cannot overwrite the lock.

### Definition Files (agent- and human-editable)

`api.yaml`

```yaml
id: customer-balances
name: 获取客户余额
method: GET
operation: SELECT
path: /v1/customers/{customerId}/balances
owner: 支付平台
group: 客户
source: PostgreSQL Payments
schema: public
security: OAuth 2.0
cache: 60 sec
```

`id` is unique in the Workspace and is the directory name under `apis/`. Allocation, in order: (1) `--id` / `createApi` `id` if passed; (2) slugify `name` by keeping ASCII letters and digits, turning spaces/underscores into `-`, lowercasing, collapsing repeated `-`; (3) if that slug is empty or already used, `api-<n>` with the smallest unused positive integer. Trim leading/trailing `-` after collapsing. So `新建 SQL API 4` → `sql-api-4` (not `-sql-api-4`); `获取客户余额` → `api-1` if `api-1` is free. Seeded demo ids stay as chosen slugs (`customer-balances`, `monthly-revenue`, `stock-adjustment`). `createApi` returns the allocated `id`.

`query.sql` is raw SQL, unchanged from today's editor contents.

`params.yaml`

```yaml
- name: customerId
  type: UUID
  source: Path
  example: "550e8400-e29b-41d4-a716-446655440000"
  required: true
```

`fields.yaml`

```yaml
- name: account_id
  type: UUID
  permission: Allowed
- name: customer_count
  type: INTEGER
  permission: Denied
```

Field names, types, and Allowed/Denied keep the current prototype vocabulary so existing field-permission behavior ports without translation.

### Kernel-owned `.state/`

Agents and the workbench must not edit these files. Skills say so explicitly. The Kernel refuses to treat hand-edited `.state/` as authoritative if it cannot parse it; it reports `SQLAPI_STATE_CORRUPT` rather than guessing.

`head.json` — last definition the Kernel accepted. Always present after `createApi`. Absent or unreadable `head.json` is `SQLAPI_STATE_CORRUPT`. Demo bundles commit `head.json` next to `review.json`.

```json
{ "definitionHash": "sha256:..." }
```

`definitionHash` is SHA-256 of the canonical bytes of the four Definition Files in this order: `api.yaml`, `query.sql`, `params.yaml`, `fields.yaml`. Canonical bytes are the file contents as stored on disk.

`head.json` is rewritten only when the Kernel accepts the current disk bytes as the new definition: `createApi`, `saveDefinition`, holder `validate`, `submitReview`, `schedule`, `publish`, `rollback`. `debug` and `renewLock` never write `head.json`.

`lock.json` — absent means unlocked.

```json
{
  "holder": "local-dev",
  "source": "agent",
  "acquiredAt": "2026-08-16T10:00:00Z",
  "expiresAt": "2026-08-16T10:30:00Z",
  "definitionHash": "sha256:..."
}
```

`source` is `web`, `cli`, or `agent`. `lock.json` `definitionHash` is diagnostic (hash at acquire). Enforcement uses holder + expiry + `head.json` only. Do not add extra holder-side checks against `lock.json` `definitionHash`.

`review.json` holds status, version, approval flags, schedule flag, and publishedAt — the current `api.review` plus `status` and `version`.

`audit.jsonl` holds Batch Write Audit / publish / rollback / lock-break summaries. One JSON object per line. Same fields as today's `makeAuditRow`, plus `actor` and `action`.

`versions/vN.yaml` and `versions/vN.sql` are snapshots written only by `publish`. `N` is the published version number. They are the source for diff and rollback. `vN.yaml` stores the non-SQL definition (api, params, fields). `vN.sql` stores SQL. Rollback restores files from an existing snapshot; it does not write a new one.

`.state/` is part of the Workspace so CLI and serve see the same review and lock. `lock.json` is ephemeral and should be gitignored via `apis/*/.state/lock.json`. `head.json`, `review.json`, `versions/`, and `audit.jsonl` are committed with the demo data.

## Studio Kernel interface

The Kernel is one deep module. Callers and tests use this interface. File I/O stays inside the module.

Actor:

```
{ id: string, source: "web" | "cli" | "agent" }
```

`id` comes from `studio.yaml` / `DATAAPI_ACTOR` / `--actor`. `source` is set by the adapter.

Operations:

| Operation | Edit Lock | Behavior |
|---|---|---|
| `listApis({ query, status })` | No | Summaries from Definition Files + `review.json` |
| `loadApi(id)` | No | Full record, including lock status |
| `diff(id)` | No | Current Definition Files vs last snapshot in `versions/` |
| `validate(id)` | No | Current rules from `Store.validate`: name, path starts with `/`, SQL present, UPDATE/DELETE require WHERE, param names, field names. If the caller holds a valid lock and validation passes, rewrite `head.json` to the current disk hash (this is how the agent path acquire → edit files → validate accepts those bytes). If the caller is not the holder, do not write `head.json`. |
| `debug(id, params, fields?)` | No | Applies the same validation rules as `validate` but never writes `head.json`. On failure: Blocked + `SQLAPI_VALIDATION_FAILED`. `fields` is an optional list of response field names the caller is asking for. If any listed name has `permission: Denied`, return `SQLAPI_FIELD_DENIED` with trace id and do not return rows. If `fields` is omitted, succeed and omit Denied fields from rows (today's workbench default). |
| `createApi(input)` | Creates and holds lock | Allocates id as specified under `api.yaml`, writes Definition Files, writes `head.json` and lock for the caller, status Draft, version 1, no `versions/` yet |
| `saveDefinition(id, actor)` | Yes | Serve: write the four definition parts from the request body, then update `head.json`. CLI: treat current disk files as the definition and update `head.json`. Sets status back to Draft unless Published. Renews lock TTL. Refuses using the lock error precedence below |
| `acquireLock(id, actor)` | — | Succeeds if absent, expired, or already held by this same actor (then renews TTL). Fails with `SQLAPI_LOCK_HELD` only when another actor holds an unexpired lock. Records diagnostic hash of current Definition Files |
| `renewLock(id, actor)` | Holder only | Extends `expiresAt` by `lockTtlMinutes`. Does not write `head.json`. Successful holder `saveDefinition`, `validate`, and `debug` also renew TTL |
| `releaseLock(id, actor)` | Holder only | Deletes `lock.json` |
| `breakLock(id, actor)` | No | Deletes `lock.json`, appends audit line. Not the daily path |
| `submitReview(id, actor)` | Yes | Sets status Review. Updates `head.json` from disk |
| `approve(id, actor)` | No | Sets `review.approved`, clears `changesRequested`, status Review. Does not change Definition Files |
| `requestChanges(id, actor)` | No | Sets `changesRequested`, clears `approved`, status Draft. Does not change Definition Files |
| `schedule(id, actor)` | Yes | Sets `review.scheduled`, status Review. Same meaning as today's "已安排今晚发布". Updates `head.json` from disk |
| `publish(id, actor)` | Yes | High risk + not approved → `SQLAPI_PUBLISH_NEEDS_APPROVAL`. Let `n` be 1 + the current maximum snapshot number, or 1 if `versions/` is empty. Write `versions/v{n}.yaml` and `versions/v{n}.sql` from current Definition Files. Set `version` to `n`, status Published, update `head.json`, audit PUBLISH |
| `rollback(id, actor, toVersion?)` | Yes | Default `toVersion` is the largest snapshot number strictly less than current `review.version` (the previous published version). After a publish of v2, omitted `toVersion` is 1. If there is no such snapshot (never published, or only `v1` exists and version is 1), `SQLAPI_NO_SNAPSHOT`. Explicit `--to N` / `{ "toVersion": N }` uses that N. Restore Definition Files from `versions/v{toVersion}`. Set `version` to `toVersion`, status Published, update `head.json`, audit ROLLBACK. Do not delete newer snapshot files. The next `publish` writes `max(existing snapshot numbers)+1` |

Risk uses the current `computeRisk`: DELETE or UPDATE → High; any Denied field → Medium; else Low. Publish policy stays: High requires approval; otherwise publish may proceed.

Unknown `id` → `SQLAPI_NOT_FOUND`.

Lock errors on mutating calls, first match wins:

1. `SQLAPI_NOT_FOUND` if the API id does not exist
2. `SQLAPI_STATE_CORRUPT` if `.state/` cannot be parsed or `head.json` is missing
3. `SQLAPI_LOCK_HELD` if an unexpired lock exists and the caller is a different actor
4. `SQLAPI_LOCK_STALE` if the caller does not hold a valid lock and the on-disk definition hash ≠ `head.json` (Definition Files drifted while unlocked)
5. `SQLAPI_LOCK_REQUIRED` if the caller does not hold a valid lock and the on-disk hash equals `head.json`

A holder may edit Definition Files freely. Holder `validate` / `saveDefinition` / `submit` / `schedule` / `publish` / `rollback` update `head.json` to the current disk hash. `renewLock` and `debug` do not. After the documented agent path (acquire → edit files → validate → release), disk hash equals `head.json`, so a later unlocked mutate is `SQLAPI_LOCK_REQUIRED`. If they edit files and release without a passing holder `validate` or `save`, disk ≠ `head.json` and the next mutate is `SQLAPI_LOCK_STALE`.

`validate` and `debug` always run against disk; if the caller is not the holder they include a warning (`details.lock`) but still return validation/debug results.

`diff(id)` compares current Definition Files to the highest snapshot. If `versions/` is empty, `diff` returns an empty previous side (not an error).

`createApi` input: `{ name, path, method, operation, id? }` with the same defaults as today's `Store.createApi` for omitted fields.

## Edit Lock

See also ADR-0015.

- Granularity: one lock per SQL API.
- Shared by CLI and Web. Same file, same rules.
- Required for: writing Definition Files through the Kernel, submit review, schedule, publish, rollback.
- Not required for: list, show, diff, validate, debug, approve, request-changes.
- Lease: `lockTtlMinutes` (default 30). Heartbeat via save / validate / debug / explicit renew / workbench ping while this API is selected in the tab (any stage) and the tab is the holder.
- Lifetime: the lock is held across workbench stages (author → debug → review). Switching from the authoring view to review does **not** release it. Release happens on explicit `lock release`, workbench session/tab close, or TTL expiry. Heartbeat while the API is selected in this tab, on any stage.
- Workbench: first edit, or the first author-side mutating action (`save`, `submit`, `schedule`, `publish`, `rollback`), calls `acquireLock` if this actor does not already hold it. If held by another actor, the form is read-only and those actions are rejected with the holder and expiry.
- CLI/agent: skills require `dataapi lock acquire` before edits and `dataapi lock release` when the whole authoring-and-publish session ends, not when leaving a single command.
- Bypass: an agent can still write bytes to Definition Files with an editor. The Kernel does not chmod the files. The next mutating Kernel call uses the precedence above: drifted unlocked files → `SQLAPI_LOCK_STALE`; unchanged unlocked files → `SQLAPI_LOCK_REQUIRED`; another holder → `SQLAPI_LOCK_HELD`.
- Scope: this Workspace only. Two clones do not share locks.

## CLI

Binary name: `dataapi`. Wired from `package.json` `bin`. Default Workspace is `cwd`.

```
dataapi api list [--status] [--query]
dataapi api show <id>
dataapi api init [--name --path --method --operation --id]
dataapi api save <id>
dataapi api validate <id>
dataapi api debug <id> [--param k=v] [--field name]
dataapi api diff <id>
dataapi api submit <id>
dataapi api approve <id>
dataapi api request-changes <id>
dataapi api schedule <id>
dataapi api publish <id>
dataapi api rollback <id> [--to N]
dataapi lock acquire <id>
dataapi lock renew <id>
dataapi lock release <id>
dataapi lock break <id>
dataapi lock status <id>
dataapi serve [--port]
```

Human-readable text is the default. `--json` prints the Kernel result including `code` and `traceId`. Non-zero exit on any Error Code.

`api init` is `createApi`. After init the caller holds the Edit Lock. `api save` is `saveDefinition` (accept current disk files). `--param` and `--field` may be repeated.

`serve` default port: 4173 (matches the current QA notes). Serves the existing `index.html` / `styles.css` / client `app.js` and the `/api/*` routes below.

## Local HTTP (serve only)

Not an agent interface. Skills do not mention these routes.

Actor: header `X-DataAPI-Actor` if present, else `studio.yaml` actor. Source is always `web`.

| Method | Path | Kernel |
|---|---|---|
| GET | `/api/apis` | `listApis` |
| GET | `/api/apis/:id` | `loadApi` |
| GET | `/api/apis/:id/diff` | `diff` |
| POST | `/api/apis` | `createApi` |
| PUT | `/api/apis/:id` | `saveDefinition` — body `{ "api": { ...api.yaml fields }, "sql": "...", "params": [...], "fields": [...] }` |
| POST | `/api/apis/:id/validate` | `validate` |
| POST | `/api/apis/:id/debug` | `debug` — body `{ "params": { "k": "v" }, "fields": ["name"] }`. `fields` omitted means omit Denied columns on success |
| POST | `/api/apis/:id/submit` | `submitReview` |
| POST | `/api/apis/:id/approve` | `approve` |
| POST | `/api/apis/:id/request-changes` | `requestChanges` |
| POST | `/api/apis/:id/schedule` | `schedule` |
| POST | `/api/apis/:id/publish` | `publish` |
| POST | `/api/apis/:id/rollback` | `rollback` — body `{ "toVersion": 2 }` or `{}` for the same default as omitted CLI `--to` (largest snapshot < current version) |
| GET | `/api/locks/:id` | lock view from `loadApi` |
| POST | `/api/locks/:id/acquire` | `acquireLock` |
| POST | `/api/locks/:id/renew` | `renewLock` |
| POST | `/api/locks/:id/release` | `releaseLock` |
| POST | `/api/locks/:id/break` | `breakLock` |

JSON body/response. Errors: `{ code, message, traceId, details? }`. HTTP 409 for `SQLAPI_LOCK_HELD` / `SQLAPI_LOCK_REQUIRED` / `SQLAPI_LOCK_STALE`, 404 for missing API, 400 for validation / publish policy / denied field / corrupt state / no snapshot, 200 otherwise.

Workbench `Store` keeps only UI state: selected id, stage, filter, query, env, dirty flag, last validation, last debug result. Every mutation goes through these routes. `window.DataAPIStudioArchitecture` may expose the thin client, not a second rule engine.

Governance pages that are not API lifecycle (packages, policy matrix, error catalog, consumer view) may keep their current static markup for this version.

## Skills

Three skills ship in `skills/`. Each is a `SKILL.md` an external agent can load.

### `author-sql-api`

Use when creating or changing a SQL API.

1. `dataapi lock acquire <id>` (or `api init` for a new one).
2. Edit only `api.yaml`, `query.sql`, `params.yaml`, `fields.yaml`.
3. Never edit `.state/`.
4. `dataapi api validate <id>` (passing validate as holder updates `head.json`).
5. Optional `dataapi api save <id>` if they want to accept files without re-validating.
6. Keep the lock until the whole authoring-and-publish session ends, then `lock release` unless handing off to `publish-review`.

### `debug-run`

Use when executing a Debug Run or checking field permissions.

1. Lock is not required.
2. `dataapi api debug <id> --param ...` to preview allowed columns.
3. To assert a field is denied: `dataapi api debug <id> --field <deniedName>`. Expect `SQLAPI_FIELD_DENIED`. Without `--field`, Denied columns are omitted from rows.
4. If Blocked / `SQLAPI_VALIDATION_FAILED`, switch to `author-sql-api`. Do not invent a successful payload.

### `publish-review`

Use when submitting review, publishing, or rolling back.

1. Author-side actions (`submit`, `schedule`, `publish`, `rollback`) require the Edit Lock.
2. `approve` / `request-changes` do not take the author's lock and must not edit Definition Files.
3. High risk without approval: do not retry `publish` until `approve`.
4. After the session, `lock release`.

Skills describe Error Codes and the lock protocol. They do not describe `/api` routes.

## Error codes

The Kernel is the only producer. CLI and Web display the code. New codes:

| Code | When |
|---|---|
| `SQLAPI_VALIDATION_FAILED` | Definition fails current validate rules |
| `SQLAPI_LOCK_HELD` | Another actor holds an unexpired Edit Lock |
| `SQLAPI_LOCK_REQUIRED` | Mutating call without a lock held by the caller |
| `SQLAPI_LOCK_STALE` | Caller does not hold a valid lock and on-disk hash ≠ `head.json` |
| `SQLAPI_FIELD_DENIED` | `debug` was called with a Denied name in `fields` |
| `SQLAPI_PUBLISH_NEEDS_APPROVAL` | High-risk publish without approval |
| `SQLAPI_NOT_FOUND` | Unknown API id |
| `SQLAPI_STATE_CORRUPT` | `.state/` cannot be parsed, or `head.json` is missing |
| `SQLAPI_NO_SNAPSHOT` | `rollback` with no matching `versions/vN` |

Every failure includes `code`, `message`, `traceId`. Lock errors include holder and `expiresAt` in `details`. Retriable lock conflicts say so in `details.retry`.

Empty success payloads on failure are forbidden (ADR-0007).

## Testing

Kernel tests (Node, temporary Workspace directory) are the source of truth for rules:

- validate: missing name/SQL, path without `/`, UPDATE/DELETE without WHERE, blank param/field names
- Edit Lock: second actor acquire fails; expired lock can be acquired; break writes audit; holder can renew; non-holder cannot release
- `SQLAPI_LOCK_STALE` after an unlocked file edit (disk hash ≠ `head.json`) on the next mutating call
- `SQLAPI_LOCK_REQUIRED` on a mutating call when unlocked and disk hash still equals `head.json`
- High-risk publish blocked; after approve, publish writes `versions/` and increments version
- `debug` without `fields` omits Denied columns; `debug` with a Denied name in `fields` → `SQLAPI_FIELD_DENIED`
- `schedule` sets `review.scheduled` and status Review
- rollback restores Definition Files from `versions/vN`; rollback with no snapshot → `SQLAPI_NO_SNAPSHOT`
- first publish writes `versions/v1` and sets version to 1; second publish writes `v2`

CLI tests: exit code and `--json` `code` for the same cases. Do not assert decorative text.

Playwright: start `dataapi serve`, then walk the human path (create, lock makes a second actor read-only, debug, publish review). Assert Kernel-backed on-page results, not literals that used to live only in `app.js`. Point at `http://127.0.0.1:4173/` instead of `file://`.

Governance rules that can be tested through the Kernel interface should not remain Playwright-only.

## Migration of this prototype

Order is fixed because later steps depend on the Kernel existing:

1. Add `src/kernel` and port `validate`, `runDebug`, `publish`, `rollback`, `computeRisk`, version snapshots, and audit row shape. Cover with Kernel tests.
2. Add Edit Lock and the new Error Codes. Cover with Kernel tests.
3. Write `studio.yaml` and migrate the three demo APIs into `apis/`. Delete `initialApis`.
4. Add `src/cli` and the `dataapi` binary.
5. Add `src/serve` HTTP adapter. Change `app.js` into a client of `/api`. Keep visual layout.
6. Add the three skills.
7. Retarget Playwright to the served app. Update `package.json` scripts (`dataapi`, `serve`, `test`).
8. README: `npx dataapi serve` is the only supported way to open the workbench.

`styles.css` and the workbench information architecture stay unless a lock banner or read-only authoring state requires a small UI addition.

## Repository seams after the change

| Path | Role |
|---|---|
| `src/kernel` | Deep module. Interface = operations table above |
| `src/cli` | Thin adapter |
| `src/serve` | Thin HTTP adapter + static files |
| `app.js` / `index.html` / `styles.css` | Human workbench client and chrome |
| `apis/` | Workspace data |
| `skills/` | Agent instructions |
| `tests/kernel` | Rule tests |
| `tests/cli` | Exit code / JSON tests |
| `tests/prd.spec.js` | Human flow |

Do not put validate/publish/lock logic in `app.js` or the CLI command parser.

## Open questions

None remaining from the design conversation.
