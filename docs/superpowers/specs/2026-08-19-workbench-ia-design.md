# Workbench information architecture

The human workbench stops opening on the SQL editor. Review and operations come first. Authoring remains, inside a SQL API, as one tab. The Studio Kernel, CLI, Definition Files, Edit Lock, flush-before-kernel-write rules, and the visual token layer stay as they are.

This spec is the approved information architecture. Implementation planning should follow it, not the current default `stage === "author"` shell.

## Goals

- Opening the workbench shows work to handle, not a random draft editor.
- Three top-level places: Workbench, APIs, Governance.
- A SQL API has four tabs: Overview, Author, Debug, Publish Review.
- Workbench home is three columns: pending review, locks I hold, recent publish/rollback.
- Kernel, CLI, skills, Edit Lock, and `flushIfDirty` do not change meaning.

## Non-goals

- No visual-system rewrite (colors, type, density, 1440 art direction).
- No hash routing in this version. Refresh returns to Workbench.
- No restore of the old multi-page set (consumer view, inbox as its own top-level, run-history app, home dashboard).
- No product chat agent.
- No write CLI for governance catalogs.
- No change to lock error codes or publish policy.

## Key decisions

1. **Review and operations are the human default.** Chosen over keeping the editor as the first screen so the workbench matches the agent-native split: agents edit files, people handle review, locks, and catalog.
2. **Three top-level entries, not four.** Workbench absorbs the review queue. A separate Inbox is deferred.
3. **Four tabs inside an API.** Overview is the landing tab from the catalog. Deep links from Workbench can open Review or Overview directly.
4. **Single-page shell, no hash.** Structure first. Add `#/apis/:id/review` later if people need shareable review URLs.
5. **ADR-0001 still holds.** This is still a workbench for people, not a script IDE.

## Screen map

```
[ Workbench ]  [ APIs ]  [ Governance ]
      |            |
      |            +-- catalog (search, filter, new)
      |            +-- API detail
      |                   +-- Overview
      |                   +-- Author
      |                   +-- Debug
      |                   +-- Publish Review
      |
      +-- click row --> API detail at Review or Overview
```

Top bar labels (Chinese, for Playwright): **工作台**, **API**, **治理**. Also brand and environment select. The left rail is **not** global navigation.

- On **APIs** (catalog): left rail is search, status filters, New SQL API, and the list.
- On **Workbench** and **Governance**: no API list rail. Content uses the main column (and inspector only if useful). The right inspector stays on Author and Debug only.

## Workbench

Default `section` after load.

Three columns, each a list of current work. Not a second catalog.

| Column | Source | Row | Opens |
|---|---|---|---|
| 待我审的 | `review.status === "Review"` only (do **not** pull every High-risk Draft) | name, risk, operation, lock holder if any | that API, tab **Publish Review** |
| 我锁着的 | `lock.holder` equals the current actor | name, `expiresAt`, lock `source` (`web` / `cli` / `agent`) | that API, tab **Overview** |
| 最近发布/回滚 | Read-only `listRecentAudit({ limit: 20 })` over `.state/audit.jsonl` (PUBLISH, ROLLBACK, BREAK), newest first | action, API name, `at` if present, actor, version | PUBLISH/ROLLBACK → **Publish Review**; BREAK → **Overview** |

Empty copy:

- 待我审的: `没有待审的 SQL API。`
- 我锁着的: `你没有持有编辑锁。`
- 最近发布/回滚: `还没有发布记录。`

No search box on Workbench. Finding an API is the APIs section.

Failed publish (`SQLAPI_PUBLISH_NEEDS_APPROVAL`) is a toast, not an audit row. Do not invent failure rows that were never written.

Current actor is unchanged: `studio.yaml` / `DATAAPI_ACTOR` / `X-DataAPI-Actor`.

**Read widening (allowed):**

- `listApis` summaries may include `lock`, `review`, and `risk` so Workbench and the catalog do not N+1 `loadApi`. Still read-only; must not acquire a lock.
- New Kernel read: `listRecentAudit({ limit })` merges each `apis/<id>/.state/audit.jsonl` (there is no workspace-level audit file). Sort by `at` descending; lines without `at` still appear. BREAK rows may omit `version`. Shape: `{ apiId, name, action, actor, version?, at? }[]`. `GET /api/audit?limit=20`.
- `loadApi` / `GET /api/apis/:id` includes `audit` as that file’s parsed lines so Overview can show latest events.

New audit **writes** (publish / rollback / break) add `at` as ISO-8601. Existing lines without `at` still list; the UI shows actor and version and omits the time cell.

On first paint after load: `section = workbench`, `selectedId = null`, **do not** `loadSelected`, **do not** acquire any Edit Lock. Today’s default `selectedId: customer-balances` plus acquire-on-load is forbidden — it would put 获取客户余额 into 我锁着的 on every open. A lock is acquired only on the existing author-side path (first edit / mutate / `flushIfDirty`), never by merely opening Workbench or the catalog.

## APIs catalog

The current left-rail list moves here: search, Draft / Review / Published, New SQL API.

Clicking a name opens that API on **Overview**, not Author.

Creating an API opens it on **Author** (the person just created it and needs the editor).

## API tabs

### Overview

Facts: name, route, method, operation, status, version, risk, owner, source, Edit Lock (holder, expiry, source), latest `audit` lines from `loadApi`.

Primary actions: 去编写, 去调试, 去发布评审. If this actor holds the lock: 释放锁. `lock break` stays an explicit, secondary, audited action, not a primary button.

### Author

Current editor: name, method, operation, path, source, schema, security, cache, SQL, params, fields, save, validate. Lock banner and read-only form when another actor holds the lock. Save stays clickable so `SQLAPI_LOCK_HELD` can surface.

`flushIfDirty` still runs before validate, debug, publish, schedule, rollback, and switching APIs. Entering the Publish Review tab does **not** flush (unsaved diff).

### Debug

Current Debug Run becomes this tab’s main content. It is no longer a permanent dock under Author. Request params, 运行调试, status/timing/rows, result table. Denied fields still use `SQLAPI_FIELD_DENIED` when requested.

### Publish Review

Current review: summary, version diff (in-memory current vs last snapshot), approval policy table, approve / request changes / publish / schedule / rollback. High-risk toast unchanged: `高风险 API 需要审批后才能发布`.

## Governance

Same read-only catalogs as `dataapi gov packages|policies|errors` and `GET /api/gov/*`. Layout can stay stacked panels. No new write endpoints.

## Navigation state

```
section: workbench | apis | api | governance
query, filter          // catalog only
selectedId, tab        // tab = overview | author | debug | review
dirty, validation, debugState, heldLockIds, foreignLock
```

Transitions:

| From | Action | To |
|---|---|---|
| load | — | `workbench`, `selectedId = null`, no lock |
| Workbench row (pending review) | click | `api` + `review` |
| Workbench row (my lock) | click | `api` + `overview` |
| Workbench row (publish/rollback audit) | click | `api` + `review` |
| Top: API | click | `apis` (keep `selectedId`) |
| Catalog row | click | `api` + `overview` |
| New SQL API | click | `api` + `author` (new id) |
| Overview buttons | click | corresponding tab |
| Author → Debug / Review | click tab | flush if dirty except **entering** Review |
| Top: Governance | click | `governance` |
| Browser reload | — | same as load: `workbench`, `selectedId = null` |

`Store.refresh()` after save/publish/validate stays on the current API tab. It is not a navigation reset.

## Errors and empty states

| Case | UI |
|---|---|
| Empty Workbench column | One sentence, no fake rows |
| Catalog no matches | Existing `没有匹配的 API。` |
| Foreign Edit Lock | Existing banner; save still enabled |
| High-risk publish | Existing toast |
| Governance fetch fail | That panel: `目录暂不可用。` Authoring still works |
| Unknown API id | Stay on catalog or Workbench; toast `SQLAPI_NOT_FOUND` |

Kernel error codes and CLI/skills are unchanged.

## Testing

Playwright must not assume the first screen is the editor.

- Load → Workbench column headings visible (待我审的, 我锁着的, 最近发布/回滚). `heldLockIds` is empty; 我锁着的 does not list 获取客户余额 unless this actor already held that lock from a previous session file.
- Top **API** → search, filter, create still work.
- Create / edit / validate: APIs → open 获取客户余额 → Overview → **编写** → existing authoring assertions.
- Debug: open **调试** tab, then 运行调试. No permanent bottom dock.
- Publish review: open 库存调整 → **发布评审** (or Workbench pending-review row) → diff, approve, publish, rollback.
- Second actor lock: still on Author tab, expect `SQLAPI_LOCK_HELD`.
- Governance: top **治理** → pandas, UPDATE policy, `SQLAPI_FIELD_DENIED`.
- Architecture test: Store still exposes create/validate/debug/publish/rollback. After load, `section` is `workbench` and `selectedId` is `null`. After opening 获取客户余额 from the catalog, `selectedId` is `customer-balances`.

Unit tests for Kernel/CLI do not change unless `listApis` summaries gain `lock` / `review` / `risk` for Workbench composition. If added, test that summaries stay read-only and do not acquire locks.

## Migration of the current shell

1. Add `section` + `tab` to Store. Default `workbench`.
2. Render top-level switcher. Stop using the four workflow steps as the only global nav.
3. Build Workbench from existing list/load/audit reads.
4. Move the current rail list under `section === "apis"`.
5. Split Author and Debug (remove always-on debug dock).
6. Add Overview.
7. Point Playwright at the new paths.
8. Leave `styles.css` tokens unless a layout grid must change (debug no longer a fourth row in the workspace grid).

## Open questions

None remaining from the design conversation.
