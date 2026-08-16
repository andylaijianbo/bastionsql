# Agent-native DataAPI Studio Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Replace the in-memory workbench `Store` with a Workspace of API Bundles, one Node Studio Kernel, a `dataapi` CLI, `dataapi serve`, Edit Locks, and three agent skills — without changing the human workbench's visual layout.

**Architecture:** Disk is the truth (`apis/<id>/{api.yaml,query.sql,params.yaml,fields.yaml}` plus kernel-owned `.state/`). `createKernel(workspacePath, { actor, now })` is the only module that validates, locks, publishes, or writes `.state/`. CLI calls it in-process. `dataapi serve` exposes the same methods over local HTTP. `app.js` becomes a fetch client. Skills document files + CLI only.

**Tech Stack:** Node.js (CommonJS, `node:test`, `node:http`), `yaml` package, existing Playwright for the human path.

**Spec:** `docs/superpowers/specs/2026-08-16-agent-native-studio-design.md`

---

## File map

| Path | Responsibility |
|---|---|
| `src/kernel/errors.js` | `KernelError` + error codes |
| `src/kernel/hash.js` | SHA-256 of the four Definition Files |
| `src/kernel/slug.js` | id allocation |
| `src/kernel/bundle.js` | load/save Definition Files + `.state/` |
| `src/kernel/index.js` | `createKernel` — the public interface |
| `src/cli/dataapi.js` | argv parser + stdout/`--json` + exit codes |
| `src/cli/bin.js` | `#!/usr/bin/env node` entry |
| `src/serve/server.js` | static files + `/api/*` → Kernel |
| `app.js` | workbench client (UI state only) |
| `index.html` / `styles.css` | chrome; small lock-banner addition |
| `studio.yaml` | default actor / TTL / env |
| `apis/*` | three migrated demo bundles |
| `skills/*/SKILL.md` | agent instructions |
| `tests/helpers/workspace.js` | temp Workspace factory |
| `tests/kernel/*.test.js` | rule tests |
| `tests/cli/*.test.js` | exit code + `--json` |
| `tests/prd.spec.js` | human path against `dataapi serve` |

Do not put validate / publish / lock rules in `app.js` or the CLI parser.

No Express. No TypeScript. No product chat agent. No public agent HTTP.

---

### Task 1: Kernel errors, hash, slug, temp workspace helper

**Files:**
- Create: `src/kernel/errors.js`
- Create: `src/kernel/hash.js`
- Create: `src/kernel/slug.js`
- Create: `tests/helpers/workspace.js`
- Create: `tests/kernel/slug.test.js`
- Create: `tests/kernel/hash.test.js`
- Modify: `package.json` (add `yaml`, add `"test:unit": "node --test tests/kernel tests/cli"`)

- [ ] **Step 1: Write failing slug + hash tests**

`tests/kernel/slug.test.js`:

```js
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { allocateId, slugify } = require("../../src/kernel/slug");

test("slugify strips non-ASCII and trims dashes", () => {
  assert.equal(slugify("新建 SQL API 4"), "sql-api-4");
  assert.equal(slugify("获取客户余额"), "");
});

test("allocateId uses explicit id, then slug, then api-n", () => {
  assert.equal(allocateId({ id: "customer-balances", name: "X", used: [] }), "customer-balances");
  assert.equal(allocateId({ name: "新建 SQL API 4", used: [] }), "sql-api-4");
  assert.equal(allocateId({ name: "获取客户余额", used: [] }), "api-1");
  assert.equal(allocateId({ name: "获取客户余额", used: ["api-1"] }), "api-2");
  assert.equal(allocateId({ name: "新建 SQL API 4", used: ["sql-api-4"] }), "api-1");
});
```

`tests/kernel/hash.test.js`:

```js
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { definitionHash } = require("../../src/kernel/hash");

test("hash is sha256 of api.yaml + query.sql + params.yaml + fields.yaml bytes in that order", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dataapi-hash-"));
  fs.writeFileSync(path.join(dir, "api.yaml"), "a");
  fs.writeFileSync(path.join(dir, "query.sql"), "b");
  fs.writeFileSync(path.join(dir, "params.yaml"), "c");
  fs.writeFileSync(path.join(dir, "fields.yaml"), "d");
  const crypto = require("node:crypto");
  const expected = crypto.createHash("sha256").update("a").update("b").update("c").update("d").digest("hex");
  assert.equal(definitionHash(dir), `sha256:${expected}`);
});
```

- [ ] **Step 2: Run tests — expect FAIL**

Run: `node --test tests/kernel/slug.test.js tests/kernel/hash.test.js`

Expected: `Cannot find module` for `src/kernel/slug` and `src/kernel/hash`.

- [ ] **Step 3: Implement helpers**

`src/kernel/errors.js`:

```js
const CODES = {
  SQLAPI_VALIDATION_FAILED: "SQLAPI_VALIDATION_FAILED",
  SQLAPI_LOCK_HELD: "SQLAPI_LOCK_HELD",
  SQLAPI_LOCK_REQUIRED: "SQLAPI_LOCK_REQUIRED",
  SQLAPI_LOCK_STALE: "SQLAPI_LOCK_STALE",
  SQLAPI_FIELD_DENIED: "SQLAPI_FIELD_DENIED",
  SQLAPI_PUBLISH_NEEDS_APPROVAL: "SQLAPI_PUBLISH_NEEDS_APPROVAL",
  SQLAPI_NOT_FOUND: "SQLAPI_NOT_FOUND",
  SQLAPI_STATE_CORRUPT: "SQLAPI_STATE_CORRUPT",
  SQLAPI_NO_SNAPSHOT: "SQLAPI_NO_SNAPSHOT"
};

class KernelError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.code = code;
    this.traceId = require("node:crypto").randomBytes(4).toString("hex");
    this.details = details;
  }

  toJSON() {
    return { code: this.code, message: this.message, traceId: this.traceId, details: this.details };
  }
}

module.exports = { CODES, KernelError };
```

`src/kernel/slug.js`: implement `slugify` (keep `[a-zA-Z0-9]`, spaces/underscores → `-`, lower case, collapse `-`, trim `-`). `allocateId({ id, name, used })` as specified.

`src/kernel/hash.js`: read the four files in order (missing file = empty bytes), `sha256:` + hex.

`tests/helpers/workspace.js`:

```js
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

function makeWorkspace() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "dataapi-ws-"));
  fs.writeFileSync(path.join(root, "studio.yaml"), "actor: alice\nlockTtlMinutes: 30\nenv: Dev\n");
  fs.mkdirSync(path.join(root, "apis"));
  return root;
}

module.exports = { makeWorkspace };
```

`package.json`: add dependency `yaml` (`npm install yaml`). Add script `"test:unit": "node --test tests/kernel"` for now (`tests/cli` does not exist until Task 10). Keep `"test": "npm run test:unit && playwright test"`.

- [ ] **Step 4: Run tests — expect PASS**

Run: `node --test tests/kernel/slug.test.js tests/kernel/hash.test.js`

Expected: 3 passing.

- [ ] **Step 5: Commit**

```bash
git add src/kernel/errors.js src/kernel/hash.js src/kernel/slug.js tests/helpers/workspace.js tests/kernel/slug.test.js tests/kernel/hash.test.js package.json package-lock.json
git commit -m "feat: add kernel hash, slug, and error types"
```

If the repo still has no commits, this commit may include only these files (do not dump screenshots).

---

### Task 2: createKernel — createApi, listApis, loadApi

**Files:**
- Create: `src/kernel/bundle.js`
- Create: `src/kernel/index.js`
- Create: `tests/kernel/create-load.test.js`

- [ ] **Step 1: Write failing tests**

```js
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { makeWorkspace } = require("../helpers/workspace");
const { createKernel } = require("../../src/kernel");
const { CODES } = require("../../src/kernel/errors");

const alice = { id: "alice", source: "cli" };

test("createApi writes a bundle and holds the lock", () => {
  const kernel = createKernel(makeWorkspace());
  const created = kernel.createApi({ name: "获取客户余额", path: "/v1/x" }, alice);
  assert.equal(created.id, "api-1");
  const loaded = kernel.loadApi("api-1");
  assert.equal(loaded.api.name, "获取客户余额");
  assert.equal(loaded.review.status, "Draft");
  assert.equal(loaded.review.version, 1);
  assert.equal(loaded.lock.holder, "alice");
  assert.ok(loaded.head.definitionHash.startsWith("sha256:"));
});

test("listApis filters by query and status", () => {
  const kernel = createKernel(makeWorkspace());
  kernel.createApi({ name: "订单写入", path: "/orders" }, alice);
  kernel.createApi({ name: "客户余额", path: "/bal", id: "balances" }, alice);
  assert.equal(kernel.listApis({ query: "订单" }).length, 1);
  assert.equal(kernel.listApis({ status: "Draft" }).length, 2);
});

test("loadApi missing id throws NOT_FOUND", () => {
  const kernel = createKernel(makeWorkspace());
  assert.throws(() => kernel.loadApi("nope"), (err) => err.code === CODES.SQLAPI_NOT_FOUND);
});
```

- [ ] **Step 2: Run — expect FAIL** (`Cannot find module '../../src/kernel'`)

Run: `node --test tests/kernel/create-load.test.js`

- [ ] **Step 3: Implement `bundle.js` + `createKernel`**

`bundle.js` responsibilities: resolve `apis/<id>`, read/write `api.yaml` / `query.sql` / `params.yaml` / `fields.yaml` via `yaml`, read/write `.state/head.json`, `lock.json`, `review.json`, append `audit.jsonl`, list snapshot numbers in `.state/versions`. Missing `head.json` on an existing bundle → throw `SQLAPI_STATE_CORRUPT`. Missing API dir → throw `SQLAPI_NOT_FOUND`.

Default new API fields (match today's `Store.createApi`): `method: GET`, `operation: SELECT`, `owner: 数据平台`, `group: 草稿`, `source: PostgreSQL Payments`, `schema: public`, `security: OAuth 2.0`, `cache: No cache`, one param `{ name: "id", type: "UUID", source: "Query", example: "example-id", required: true }`, fields `id` + `name` Allowed, SQL `SELECT id, name FROM example_table WHERE id = :id`.

`createKernel(workspacePath, options = {})`:
- `options.now` defaults to `() => new Date()`
- `options.actor` default from `studio.yaml` (parse with `yaml`)
- `options.lockTtlMinutes` default from `studio.yaml` or 30
- methods: start with `createApi`, `listApis`, `loadApi`

`createApi` writes the four files + `head.json` + `review.json` `{ status, version: 1, approved: false, changesRequested: false, scheduled: false, publishedAt: null }` + `lock.json` for the caller. No `versions/` yet.

`listApis({ query, status })` matches name/path/group/owner (case-insensitive) and `review.status`.

- [ ] **Step 4: Run — expect PASS**

Run: `node --test tests/kernel/create-load.test.js`

- [ ] **Step 5: Commit**

```bash
git add src/kernel/bundle.js src/kernel/index.js tests/kernel/create-load.test.js
git commit -m "feat: create, list, and load API bundles"
```

---

### Task 3: validate + risk

**Files:**
- Modify: `src/kernel/index.js`
- Create: `tests/kernel/validate.test.js`

- [ ] **Step 1: Write failing tests**

Port today's `Store.validate` rules. Cases:
- empty name → `SQLAPI_VALIDATION_FAILED`, messages include `名称必填。`
- path without `/` → `路由必须以 / 开头。`
- empty SQL → `SQL 必填。`
- UPDATE/DELETE without `\bwhere\b` → `${operation} 必须带 WHERE 条件。`
- blank param or field name → corresponding message
- valid API → `{ status: "Passed", messages: [] }`
- holder + Passed → `head.json` hash updates after on-disk SQL edit
- non-holder + Passed → `head.json` unchanged after on-disk SQL edit; result still `{ status: "Passed" }` and includes `details.lock` (holder + expiresAt) so CLI can warn

Use `alice` as creator (holds lock) and `bob` as non-holder for the last case.

- [ ] **Step 2: Run — expect FAIL** (`validate is not a function`)

Run: `node --test tests/kernel/validate.test.js`

- [ ] **Step 3: Implement `kernel.validate(id, actor)`**

Same checks as `app.js` `Store.validate` (lines 170–180). Return `{ status, messages }`. If actor holds a valid lock and Passed, rewrite `head.json` and renew lock TTL. Never throw on validation failure — return Failed (CLI maps this to non-zero + `SQLAPI_VALIDATION_FAILED` later). `loadApi` should include `risk` via `computeRisk`: DELETE/UPDATE → High; any Denied field → Medium; else Low.

- [ ] **Step 4: Run — expect PASS**

- [ ] **Step 5: Commit** `test: validate definition rules and holder head.json update`

---

### Task 4: debug

**Files:**
- Modify: `src/kernel/index.js` (port `buildResultRows` / `sampleValue` from `app.js` 311–332)
- Create: `tests/kernel/debug.test.js`

- [ ] **Step 1: Write failing tests**

- invalid SQL → `{ status: "Blocked", code: "SQLAPI_VALIDATION_FAILED", resultRows: [] }` and `head.json` unchanged even for holder
- valid, no `fields` → status `200 OK`, 3 rows, Denied names absent (`customer_count` not in row keys)
- `fields: ["customer_count"]` on a Denied field → throws `SQLAPI_FIELD_DENIED` with `traceId`
- `fields` of only Allowed names → those columns present

Seed Denied fields by writing `fields.yaml` on disk while alice still holds the lock from `createApi`, then holder `validate` (do **not** call `saveDefinition` — it does not exist until Task 6). `debug` itself must not write `head.json`.

- [ ] **Step 2: Run — expect FAIL**

- [ ] **Step 3: Implement `debug(id, actor, { params, fields })`**

Apply validate rules without writing `head.json`. Denied requested by name → throw `KernelError(SQLAPI_FIELD_DENIED, ...)`. Else build three sample rows from Allowed fields (copy `sampleValue`). If holder, renew TTL only. Return `{ status: "200 OK", time: "74 ms", rows, cache, resultRows }`.

- [ ] **Step 4: Run — expect PASS**

- [ ] **Step 5: Commit** `feat: debug run with explicit denied-field errors`

---

### Task 5: Edit Lock

**Files:**
- Modify: `src/kernel/index.js`
- Create: `tests/kernel/lock.test.js`

- [ ] **Step 1: Write failing tests**

```js
// actors alice / bob; inject now so expiry is testable
const clock = { t: Date.parse("2026-08-16T10:00:00Z") };
const kernel = createKernel(ws, { now: () => new Date(clock.t) });

// bob acquire while alice holds → SQLAPI_LOCK_HELD, details.holder === "alice", details.expiresAt set, details.retry true
// alice acquire again → success (renew)
// bob release while alice holds → throw (only holder releases) — use SQLAPI_LOCK_HELD
// alice release → lock absent
// expired lock: set clock + 31 minutes, bob acquire succeeds
// breakLock by bob → lock gone, audit.jsonl contains action BREAK
// renewLock by non-holder → SQLAPI_LOCK_HELD
```

- [ ] **Step 2: Run — expect FAIL**

- [ ] **Step 3: Implement acquire / renew / release / break**

Valid lock = file exists AND `expiresAt > now()`. Same-holder acquire renews TTL. `breakLock` deletes file and appends audit `{ action: "BREAK", actor, ... }`. `lock.json` `definitionHash` is diagnostic only — do not compare it for enforcement.

- [ ] **Step 4: Run — expect PASS**

- [ ] **Step 5: Commit** `feat: exclusive leased edit lock`

---

### Task 6: saveDefinition + lock error precedence

**Files:**
- Modify: `src/kernel/index.js`
- Create: `tests/kernel/save-lock-errors.test.js`

- [ ] **Step 1: Write failing tests**

Mutating helper: `saveDefinition(id, actor, patch?)`. **Always** run `assertMutable` *before* any write. Only if it succeeds: if `patch` is provided (serve), write those files then update `head.json`; if omitted (CLI), accept current disk into `head.json`.

Precedence on `saveDefinition` (also assert the rejected caller left `query.sql` and `head.json` bytes unchanged):
1. unknown id → `SQLAPI_NOT_FOUND`
2. delete `head.json` → `SQLAPI_STATE_CORRUPT`
3. bob `saveDefinition` with patch `{ sql: "SELECT 9" }` while alice holds → `SQLAPI_LOCK_HELD`, alice's SQL still the original
4. no lock, disk hash == head → `SQLAPI_LOCK_REQUIRED`, files unchanged
5. alice creates, releases, then a process writes `query.sql` without lock, bob `saveDefinition` → `SQLAPI_LOCK_STALE`, bob's patch not written
6. alice holds, `saveDefinition` with patch `{ sql: "SELECT 1" }` → disk + head updated, status Draft

- [ ] **Step 2: Run — expect FAIL**

- [ ] **Step 3: Implement `assertMutable(id, actor)` used by save / submit / schedule / publish / rollback**

Follow spec order exactly. Never write Definition Files until `assertMutable` returns. Then write patch files if given, update `head.json`, renew TTL, set status Draft unless Published.

- [ ] **Step 4: Run — expect PASS**

- [ ] **Step 5: Commit** `feat: save definition with lock error precedence`

---

### Task 7: submit, approve, requestChanges, schedule

**Files:**
- Modify: `src/kernel/index.js`
- Create: `tests/kernel/review.test.js`

- [ ] **Step 1: Write failing tests**

- `submitReview` without lock → `SQLAPI_LOCK_REQUIRED`
- `submitReview` with lock → status `Review`, head updated
- `approve` without lock (bob) → `approved: true`, status `Review`, SQL unchanged
- `requestChanges` → `changesRequested: true`, `approved: false`, status `Draft`
- `schedule` with lock → `scheduled: true`, status `Review`

- [ ] **Step 2–4: Implement and prove PASS**

- [ ] **Step 5: Commit** `feat: review submit, approve, request-changes, schedule`

---

### Task 8: publish, rollback, diff

**Files:**
- Modify: `src/kernel/index.js`
- Create: `tests/kernel/publish-rollback.test.js`

- [ ] **Step 1: Write failing tests**

- UPDATE API, no approve, `publish` → `SQLAPI_PUBLISH_NEEDS_APPROVAL`
- SELECT API `publish` → writes `.state/versions/v1.yaml` + `v1.sql`, `version === 1`, status Published, audit PUBLISH
- second `publish` → `v2`, `version === 2`
- `diff` after changing SQL (holder save) → previous side has v2 SQL, current has new SQL
- `diff` on never-published API → previous side empty, not an error
- after two publishes, `rollback()` (omit toVersion) restores v1 SQL, `version === 1`, `v2` files still on disk, next `publish` writes `v3`
- never-published `rollback` → `SQLAPI_NO_SNAPSHOT`
- `rollback({ toVersion: 99 })` → `SQLAPI_NO_SNAPSHOT`

High-risk is UPDATE/DELETE. Creator already holds lock from `createApi`.

- [ ] **Step 2–4: Implement snapshot write/read in `bundle.js`; `publish` / `rollback` / `diff`**

`vN.yaml` = `{ api, params, fields }`. `vN.sql` = SQL text. Default rollback `toVersion` = max snapshot **strictly less than** `review.version`.

- [ ] **Step 5: Commit** `feat: publish snapshots, diff, and rollback`

---

### Task 9: Demo Workspace on disk

**Files:**
- Create: `studio.yaml`
- Create: `apis/customer-balances/**`
- Create: `apis/monthly-revenue/**`
- Create: `apis/stock-adjustment/**`
- Modify: `.gitignore` (add `apis/*/.state/lock.json`)
- Create: `tests/kernel/demo-workspace.test.js`

- [ ] **Step 1: Write a test that `createKernel(process.cwd())` (or a copied fixture) lists three APIs by Chinese name, stock-adjustment is High/Review, customer-balances has Denied `customer_count`**

Do not point unit tests at the live repo root if developers have dirty locks — copy the three bundles into a temp dir in the test, or load from `apis/` read-only for list/load/debug only.

Prefer: `createKernel` against repo root in this test is OK if the test never acquires a lock / never writes. Just `listApis` + `loadApi` + `debug`.

- [ ] **Step 2: Run — expect FAIL** (no `apis/`)

- [ ] **Step 3: Write the three bundles**

Ids: `customer-balances`, `monthly-revenue`, `stock-adjustment` (spec slugs, not the old `api_customer_balances` ids). Copy SQL/params/fields/owners from `app.js` `initialApis`.

`studio.yaml`:

```yaml
actor: local-dev
lockTtlMinutes: 30
env: Dev
```

State:
- customer-balances: Draft, version 3, `head.json` matching files, no lock. Include `versions/v1` + `v2` so diff works.
- monthly-revenue: Published, version 12, approved, `versions/v12` (+ `v11` so default rollback has a target).
- stock-adjustment: Review, version 6, not approved, High (UPDATE), `versions/v1`..`v6` so the next publish writes `v7` (keeps the current Playwright “已发布 v7” path).

Compute `head.json` hashes by running a tiny script after writing files: `node -e "console.log(require('./src/kernel/hash').definitionHash('apis/customer-balances'))"` and paste.

`.gitignore`: add `apis/*/.state/lock.json`.

- [ ] **Step 4: Run — expect PASS**

- [ ] **Step 5: Commit** `feat: migrate demo APIs to workspace bundles`

---

### Task 10: CLI

**Files:**
- Create: `src/cli/dataapi.js`
- Create: `src/cli/bin.js`
- Create: `tests/cli/cli.test.js`
- Modify: `package.json` (`"bin": { "dataapi": "src/cli/bin.js" }`, change `test:unit` to `node --test tests/kernel tests/cli`)

- [ ] **Step 1: Write failing CLI tests**

Use `node:child_process`.spawnSync on `src/cli/bin.js` with `cwd: makeWorkspace()`, `env: { ...process.env, DATAAPI_ACTOR: "alice" }`.

Cases (assert `status` and `JSON.parse(stdout).code` only, not prose):
- `api init --name 客户余额 --path /bal --json` → 0, stdout has `id`
- `api validate missing --json` → non-zero, `SQLAPI_NOT_FOUND`
- after init, second actor `DATAAPI_ACTOR=bob api publish <id> --json` → `SQLAPI_LOCK_HELD` or `SQLAPI_LOCK_REQUIRED` depending on whether init still holds alice’s lock (it does) → `SQLAPI_LOCK_HELD`
- `api debug <id> --field customer_count --json` after adding a Denied field → `SQLAPI_FIELD_DENIED`
- `lock acquire` / `lock status --json` / `lock release`

- [ ] **Step 2: Run — expect FAIL**

- [ ] **Step 3: Implement CLI**

`bin.js`: `#!/usr/bin/env node` then `require("./dataapi").main(process.argv.slice(2))`.

`dataapi.js`: parse `--workspace`, `--actor`, `--json`, `--param k=v` (repeat), `--field name` (repeat), `--to N`, `--port`, `--name`, `--path`, `--method`, `--operation`, `--id`, `--status`, `--query`. Map commands 1:1 to Kernel. On `KernelError`, print `error.toJSON()` if `--json` else `code: message`, exit 1. On validate Failed, exit 1 with `SQLAPI_VALIDATION_FAILED`. `serve` is Task 11 — if invoked early, throw “not implemented” only until Task 11; do not ship that message.

Default workspace = `--workspace` or `process.cwd()`. Actor resolution: `--actor` > `DATAAPI_ACTOR` > `studio.yaml` `actor`.

- [ ] **Step 4: Run — expect PASS**

- [ ] **Step 5: Commit** `feat: dataapi CLI for the SQL API lifecycle`

---

### Task 11: dataapi serve HTTP adapter

**Files:**
- Create: `src/serve/server.js`
- Create: `tests/cli/serve.test.js`
- Modify: `src/cli/dataapi.js` (`serve` starts the server)

- [ ] **Step 1: Write failing HTTP tests**

Use `createServer` export `startServer({ workspace, port: 0, actor })` returning `{ url, close }`. `fetch`:
- `POST /api/apis` `{ name, path }` → 200 with id
- `GET /api/apis` → list
- `POST /api/apis/:id/publish` as bob (`X-DataAPI-Actor: bob`) while alice holds lock → 409 `SQLAPI_LOCK_HELD`
- `POST /api/apis/missing/validate` → 404
- `POST /api/apis/:id/debug` `{ fields: ["customer_count"] }` after Denied field → 400 `SQLAPI_FIELD_DENIED`
- `GET /` serves `index.html`

Status map: 409 lock trio, 404 NOT_FOUND, 400 everything else, 200 success.

- [ ] **Step 2: Run — expect FAIL**

- [ ] **Step 3: Implement `node:http` router**

Static: `index.html`, `styles.css`, `app.js` from repo root (`path.join(__dirname, "../..")`). JSON body parse. Actor from `X-DataAPI-Actor` or `studio.yaml`. Source always `web`. Implement **every** row in the spec Local HTTP table (list/show/diff/create/save/validate/debug/submit/approve/request-changes/schedule/publish/rollback + lock acquire/renew/release/break/status). PUT body `{ api, sql, params, fields }` → `saveDefinition` only after Kernel `assertMutable`. Accept `--workspace` so Playwright can point at a temp copy. No other frameworks.

- [ ] **Step 4: Run — expect PASS**

- [ ] **Step 5: Commit** `feat: dataapi serve HTTP adapter`

---

### Task 12: Workbench becomes a Kernel client

**Files:**
- Modify: `app.js` (replace `initialApis` + `Store` rule methods with fetch client)
- Modify: `styles.css` (lock banner + read-only authoring)
- Modify: `tests/prd.spec.js` (`openApp` → `http://127.0.0.1:4173/`, drop `file://`)
- Modify: `playwright.config.js` (start serve webServer)

This is the largest UI task. Do not restyle the workbench. Do not reimplement validate/publish in the browser.

- [ ] **Step 1: Disposable Workspace + Playwright bootstrap**

Do **not** point `webServer` at the committed repo `apis/`. Tests create/publish/rollback and would persist, race under parallel workers, and dirty git.

Add `tests/helpers/playwright-workspace.js` that copies `studio.yaml` + `apis/` into `fs.mkdtempSync`, then spawn:

`node src/cli/bin.js serve --port 4173 --workspace <temp>`

`playwright.config.js`:

```js
module.exports = {
  testDir: "./tests",
  testMatch: "prd.spec.js",
  timeout: 30000,
  workers: 1,
  fullyParallel: false,
  webServer: {
    command: "node tests/helpers/playwright-workspace.js",
    port: 4173,
    reuseExistingServer: false,
    timeout: 30000
  },
  use: {
    browserName: "chromium",
    viewport: { width: 1440, height: 1024 },
    baseURL: "http://127.0.0.1:4173"
  }
};
```

The helper copies fixtures, then starts serve **in the foreground** (spawn `dataapi serve` and `await` it, or listen in-process). Do not exit after spawn — Playwright waits on port 4173 and will time out if the helper daemonizes. Each `npx playwright test` run gets a fresh Review/unapproved `stock-adjustment` at version 6.

`tests/prd.spec.js`: `await page.goto("/")` instead of `pathToFileURL`. Keep the Chinese-name flows.

Update the architecture test: `Store` may still expose `createApi` / `validate` / `runDebug` / `publish` / `rollback` as **async** wrappers around `fetch`. `versionHistory` becomes the snapshot list from `loadApi` (seed data has snapshots so length > 0). Default `selectedId` is `customer-balances` (first list hit / that id), never `api_customer_balances`.

Add one new test: second actor cannot save.
- Context 1: default actor opens an API and types in the name field (acquires lock)
- Context 2: `page.setExtraHTTPHeaders({ "X-DataAPI-Actor": "intruder" })`, open the same API, expect a lock banner with the holder, expect the name field disabled, clicking 保存 shows `SQLAPI_LOCK_HELD`

- [ ] **Step 2: Run Playwright — expect FAIL** (file:// gone, Store still in-memory / serve has no client wiring)

Run: `npx playwright test tests/prd.spec.js --reporter=line`

- [ ] **Step 3: Rewrite `Store` as a client**

Pattern:
- `api(path, { method, body, headers })` → `fetch("/api/...")`
- `refresh()` loads `GET /api/apis` + `GET /api/apis/:selectedId`
- `createApi` → POST `/api/apis` then refresh
- `updateApi` / field edits stay **local** until 保存. PUT `/api/apis/:id` only on 保存 (first mutating action also POST acquire if needed)
- **Version diff on 发布评审** must use the in-memory `selectedApi` (including unsaved route/SQL edits) versus the last snapshot from `GET /api/apis/:id/diff`. The review test changes 路由 and clicks 发布评审 **without** 保存; a disk-only diff would hide `/inventory/stock-adjust-v2`
- `validate` / `runDebug` / `approve` / `publish` / `rollback` / `schedule` / `requestChanges` map to the spec routes
- Map Kernel codes to existing Chinese toasts: `SQLAPI_PUBLISH_NEEDS_APPROVAL` → `高风险 API 需要审批后才能发布`; successful publish → `已发布 v${version}`; schedule → `已安排今晚发布`
- On 409, toast `` `${data.code}: ${data.message}` `` (the lock test looks for the string `SQLAPI_LOCK_HELD`) and set `lockError`
- `beforeunload` → `POST /api/locks/:id/release` with `keepalive: true` if this tab acquired
- stage change author → review does **not** release
- heartbeat: `setInterval` 60s `POST /api/locks/:id/renew` while selected and we are holder

Delete `initialApis`. Delete `computeRisk` / `validate` rule bodies from `app.js`. Keep `ActionRegistry` toast strings that are not rules.

Lock banner: if `loaded.lock` held by another actor, show holder + expiry; disable definition inputs; hide/disable 保存 / 立即发布 / 回滚 / 定时发布 for that actor.

Keep governance pages as the current static markup.

- [ ] **Step 4: Run Playwright — expect PASS**

Also run: `npm run test:unit`

Fix `已发布 v7` if seed snapshots differ; assert `/已发布 v\d+/` rather than inventing a new number.

- [ ] **Step 5: Commit** `feat: workbench talks to studio kernel over local HTTP`

---

### Task 13: Skills + README

**Files:**
- Create: `skills/author-sql-api/SKILL.md`
- Create: `skills/debug-run/SKILL.md`
- Create: `skills/publish-review/SKILL.md`
- Create: `README.md`
- Modify: `package.json` scripts `"serve": "node src/cli/bin.js serve --port 4173"`

- [ ] **Step 1: Write the three skills exactly as the spec “Skills” section** (lock acquire first, never edit `.state/`, never mention `/api` routes, `--field` for denied, high-risk must `approve` before `publish`, release at session end)

- [ ] **Step 2: README**

Only supported human launch: `npm install` then `npx dataapi serve` (or `npm run serve`) → `http://127.0.0.1:4173`. Document CLI lifecycle + Edit Lock in a short table. State that `file:// index.html` is unsupported.

- [ ] **Step 3: Commit** `docs: add agent skills and serve README`

---

### Task 14: Final verification

- [ ] **Step 1: Run everything**

```
npm run test:unit
npx playwright test --reporter=line
node --check src/kernel/index.js
node --check src/cli/dataapi.js
node --check src/serve/server.js
node --check app.js
```

Expected: all passing, no syntax errors.

- [ ] **Step 2: Manual smoke**

`npx dataapi api list` in the repo root lists 获取客户余额 / 月度收入 / 库存调整. `npx dataapi api debug customer-balances --field customer_count --json` exits non-zero with `SQLAPI_FIELD_DENIED`.

- [ ] **Step 3: Commit only if Step 1–2 caused fixes**

---

## Out of scope (do not implement)

- Product chat agent
- Documenting `/api` in skills
- Write CLI for packages / policy matrix / error catalog
- Browser-side second Kernel
- Distributed locks across git clones
- Changing workbench visual design beyond lock banner / read-only state
