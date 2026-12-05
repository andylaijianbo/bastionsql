"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const { Readable } = require("node:stream");

process.env.DATAAPI_SECRET_KEY = process.env.DATAAPI_SECRET_KEY || "sec_edge_secret_key_strictly_32bytes";
process.env.DATAAPI_PARAM_HASH_KEY = process.env.DATAAPI_PARAM_HASH_KEY || "sec_edge_param_hash_strictly_32b";

const { CODES, KernelError } = require("../../src/kernel/errors");
const { analyzeSql, scanSql } = require("../../src/kernel/sql");
const { matchRoute } = require("../../src/server/route");
const { readBody, parseQueryParams } = require("../../src/surfaces/http-common/transport.ts");
const { resolveOboContext } = require("../../src/data-plane/guardrails/obo.ts");
const { createLoopBreaker } = require("../../src/data-plane/guardrails/loop-breaker.ts");
const { createWriteIdempotencyCache, validateSingleWriteSql } = require("../../src/server/datasource/write.ts");
const { createPythonTransformExecutor } = require("../../src/data-plane/executors");
const { createStudioServer } = require("../../src/server");

test("python-transform blocks format/format_map attribute gadgets and dunder names", async () => {
  const exec = createPythonTransformExecutor();
  await assert.rejects(
    () =>
      exec.execute({
        kind: "python-transform",
        mode: "consume",
        apiId: "py-fmt",
        environment: "prod",
        timeoutMs: 2000,
        maxRows: 10,
        params: {},
        definition: {
          api: { kind: "python-transform" },
          python: "def transform(rows, params):\n    return [{'s': '{0.__class__}'.format(rows)}]"
        }
      }),
    (err) => err instanceof KernelError && err.code === CODES.SQLAPI_SQL_REJECTED
  );
});

test("sql analyzer blocks MySQL benchmark/load_file/locks/INTO OUTFILE and PG file reads, while handling dialect-aware escaping", () => {
  for (const dangerousSql of [
    "SELECT RELEASE_LOCK('k') AS r FROM dual",
    "SELECT GET_LOCK('k', 5) AS g FROM dual",
    "SELECT BENCHMARK(1000000, MD5('a')) AS b FROM dual",
    "SELECT LOAD_FILE('/etc/passwd') AS secret FROM dual",
    "SELECT id FROM users INTO OUTFILE '/tmp/out.txt'",
    "SELECT pg_read_file('/etc/passwd') AS f",
    "SELECT pg_advisory_lock(1) AS lock_ok"
  ]) {
    const res = analyzeSql(dangerousSql, { dialect: "mysql" });
    assert.equal(res.isReadOnly, false, `Expected non-readonly for: ${dangerousSql}`);
  }

  // PostgreSQL standard string literal does NOT treat \' as escape (it ends the string!)
  const pgSegs = scanSql("SELECT 'foo\\' FROM tbl WHERE x = :p1", "postgresql");
  assert.equal(pgSegs.some((s) => s.type === "string" && s.value === "'foo\\'"), true);

  // MySQL treats \' as escaped inside string literal
  const mySegs = scanSql("SELECT 'foo\\' FROM tbl' AS s, :p1 AS p", "mysql");
  assert.equal(mySegs.some((s) => s.type === "placeholder" && s.name === "p1"), true);
});

test("loop breaker bounds maxKeys via LRU eviction without unbounded memory growth", () => {
  let now = 1000;
  const breaker = createLoopBreaker({ maxIdenticalCalls: 2, windowMs: 10000, maxKeys: 3, now: () => now });
  for (let i = 0; i < 10; i++) {
    breaker.check({ consumerId: "c1", agentSessionId: `s-${i}`, apiId: "a1", paramHash: "h1" });
  }
  // Evicted early session can invoke again without hitting limit
  breaker.check({ consumerId: "c1", agentSessionId: "s-0", apiId: "a1", paramHash: "h1" });
});

test("obo rejects mixed-case __ACTOR_ spoofing parameters", () => {
  assert.throws(
    () =>
      resolveOboContext({
        delegatedUser: { id: "u1" },
        callerParams: { __ACTOR_id: "admin" },
        declaredParams: [],
        bindingAllowedFields: ["id"]
      }),
    (err) => err instanceof KernelError && err.code === CODES.SQLAPI_PARAM_INVALID
  );
});

test("http transport readBody handles split multi-byte UTF-8 chunks cleanly and parseQueryParams ignores Object.prototype keys", async () => {
  const payload = Buffer.from(JSON.stringify({ note: "你好世界-agentic-平台" }), "utf8");
  const splitIdx = payload.indexOf(0xe4) + 1; // cut inside first UTF-8 Chinese character
  const stream = Readable.from([payload.subarray(0, splitIdx), payload.subarray(splitIdx)]);
  stream.destroy = () => {};
  const parsed = await readBody(stream);
  assert.equal(parsed.note, "你好世界-agentic-平台");

  const q = parseQueryParams(new URL("http://127.0.0.1/test?toString=1&constructor=2&ok=yes"));
  assert.equal(q.toString, "1");
  assert.equal(q.constructor, "2");
  assert.equal(q.ok, "yes");

  const nulMatch = matchRoute("/v1/items/{id}", "/v1/items/abc%00def");
  assert.equal(nulMatch.matched, false);
  assert.equal(nulMatch.invalidParam, true);
});

test("write idempotency rejects key reuse with mismatched fingerprint and stripTrailingSemicolon preserves comment semicolons", () => {
  const cache = createWriteIdempotencyCache({ ttlMs: 60000 });
  const outcome = { rows: [], rowCount: 1, truncated: false, metadata: {} };
  cache.set("ds1", "idem-1", outcome, "UPDATE t SET x=$1\u0000[1]");
  const replay = cache.get("ds1", "idem-1", "UPDATE t SET x=$1\u0000[1]");
  assert.equal(replay.metadata.replayed, true);
  assert.throws(
    () => cache.get("ds1", "idem-1", "UPDATE t SET x=$1\u0000[2]"),
    (err) => err instanceof KernelError && err.code === CODES.SQLAPI_VALIDATION_FAILED
  );

  const single = validateSingleWriteSql("UPDATE t SET a = 1 WHERE id = 2; -- note; keep", "postgresql");
  assert.equal(single.statementType, "UPDATE");
  assert.ok(single.sql.includes("-- note; keep"));
  assert.ok(!single.sql.includes("2;"));
});

test("/svc/* forwards Idempotency-Key & ?mode=dry-run, rejects array body and conflicting path/body params", async (t) => {
  const server = createStudioServer({
    ephemeral: true,
    isDevInsecure: true,
    allowedHosts: ["127.0.0.1", "localhost"],
    datasourceAdapters: {
      postgresql: {
        async testConnection() { return { ok: true }; },
        async executeQuery() { return { rows: [], rowCount: 0, truncated: false }; },
        async estimateWriteRows() { return 1; },
        async executeWrite(_ds, req) {
          return { rows: [], rowCount: 1, truncated: false, metadata: { idempotencyKey: req.idempotencyKey } };
        },
        async close() {}
      }
    }
  });
  const running = await server.listen(0, "127.0.0.1");
  t.after(() => server.close());

  await server.datasources.register({
    id: "pg-main",
    name: "PG Main",
    dialect: "postgresql",
    environment: "prod",
    connection: { host: "127.0.0.1", port: 5432, database: "app", user: "u", password: "p" }
  });
  await server.identity.createConsumer({ id: "c-http-write", name: "HTTP Write", team: "core" });
  const cred = await server.identity.issueConsumerCredential("c-http-write");
  const writeDef = {
    api: {
      name: "Update Item",
      kind: "sql-write",
      operation: "UPDATE",
      method: "POST",
      path: "/v1/items/{itemId}",
      dataSource: "pg-main",
      limits: { timeoutMs: 2000, maxRows: 20, batchThreshold: 50 }
    },
    sql: "UPDATE items SET qty = :qty WHERE id = :itemId",
    params: [
      { name: "itemId", type: "TEXT", source: "path", required: true },
      { name: "qty", type: "INTEGER", source: "body", required: true }
    ],
    fields: []
  };
  await server.store.apis.upsert({ id: "update-item", name: "Update Item", ownerTeam: "core", activeReleaseNo: 1 });
  await server.store.releases.create({ apiId: "update-item", releaseNo: 1, definition: writeDef, definitionHash: "h-w-1", environment: "prod" });
  await server.store.bindings.create({ consumerId: "c-http-write", apiId: "update-item", environment: "prod", allowedFields: [] });

  // Array JSON body rejected with 400
  const arrRes = await fetch(`${running.url}/svc/v1/items/item-1`, {
    method: "POST",
    headers: { Authorization: `Bearer ${cred.rawSecret}`, "Content-Type": "application/json" },
    body: "[1,2,3]"
  });
  assert.equal(arrRes.status, 400);

  // Conflicting path vs body itemId rejected with 400
  const conflictRes = await fetch(`${running.url}/svc/v1/items/item-1`, {
    method: "POST",
    headers: { Authorization: `Bearer ${cred.rawSecret}`, "Content-Type": "application/json" },
    body: JSON.stringify({ itemId: "item-OTHER", qty: 3 })
  });
  assert.equal(conflictRes.status, 400);

  // ?mode=dry-run forwarded over HTTP
  const dryRes = await fetch(`${running.url}/svc/v1/items/item-1?mode=dry-run`, {
    method: "POST",
    headers: { Authorization: `Bearer ${cred.rawSecret}`, "Content-Type": "application/json" },
    body: JSON.stringify({ qty: 5 })
  });
  assert.equal(dryRes.status, 200);
  const dryJson = await dryRes.json();
  assert.equal(dryJson.meta.impactSummary.estimatedRows, 1);

  // Idempotency-Key header forwarded over HTTP
  const writeRes = await fetch(`${running.url}/svc/v1/items/item-1`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${cred.rawSecret}`,
      "Content-Type": "application/json",
      "Idempotency-Key": "http-idem-1"
    },
    body: JSON.stringify({ qty: 5 })
  });
  assert.equal(writeRes.status, 200);
});
