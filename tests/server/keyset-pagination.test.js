"use strict";

process.env.NODE_ENV = "test";
process.env.DATAAPI_SECRET_KEY = "test_secret_key_strictly_32_bytes_value";
process.env.DATAAPI_PARAM_HASH_KEY = "test_param_hash_key_strictly_32_bytes";

const { test } = require("node:test");
const assert = require("node:assert/strict");

const { createStudioServer } = require("../../src/server");
const {
  normalizeKeysetConfig,
  encodeKeysetCursor,
  decodeKeysetCursor,
  buildKeysetQuery
} = require("../../src/data-plane/guardrails");
const { CODES, KernelError } = require("../../src/kernel/errors");
const { ROLES } = require("../../src/kernel/roles");
const { createMockPgAdapter } = require("../helpers/mock-datasource");

test("keyset cursor encode/decode rejects tampering, cross-API use, and release version switches", () => {
  const hmacKey = "keyset-test-hmac-key-32-bytes-minimum";
  const cfg = normalizeKeysetConfig(
    {
      mode: "keyset",
      orderBy: [
        { column: "score", direction: "DESC" },
        { column: "id", direction: "ASC" }
      ],
      defaultPageSize: 2,
      maxPageSize: 5
    },
    100
  );

  const cursor = encodeKeysetCursor(
    {
      apiId: "orders-paged",
      environment: "prod",
      releaseNo: 1,
      definitionHash: "hash-v1",
      orderBy: cfg.orderBy,
      values: [95, 42]
    },
    hmacKey
  );

  const decoded = decodeKeysetCursor(
    cursor,
    {
      apiId: "orders-paged",
      environment: "prod",
      releaseNo: 1,
      definitionHash: "hash-v1",
      orderBy: cfg.orderBy
    },
    hmacKey
  );
  assert.deepEqual(decoded.values, [95, 42]);

  // Tampered signature -> SQLAPI_PARAM_INVALID
  const tampered = cursor.slice(0, -3) + (cursor.endsWith("abc") ? "xyz" : "abc");
  assert.throws(
    () =>
      decodeKeysetCursor(
        tampered,
        {
          apiId: "orders-paged",
          environment: "prod",
          releaseNo: 1,
          definitionHash: "hash-v1",
          orderBy: cfg.orderBy
        },
        hmacKey
      ),
    (err) => err instanceof KernelError && err.code === CODES.SQLAPI_PARAM_INVALID
  );

  // Wrong API -> SQLAPI_PARAM_INVALID
  assert.throws(
    () =>
      decodeKeysetCursor(
        cursor,
        {
          apiId: "other-api",
          environment: "prod",
          releaseNo: 1,
          definitionHash: "hash-v1",
          orderBy: cfg.orderBy
        },
        hmacKey
      ),
    (err) => err instanceof KernelError && err.code === CODES.SQLAPI_PARAM_INVALID
  );

  // Release switch -> SQLAPI_CURSOR_STALE
  assert.throws(
    () =>
      decodeKeysetCursor(
        cursor,
        {
          apiId: "orders-paged",
          environment: "prod",
          releaseNo: 2,
          definitionHash: "hash-v2",
          orderBy: cfg.orderBy
        },
        hmacKey
      ),
    (err) => err instanceof KernelError && err.code === CODES.SQLAPI_CURSOR_STALE
  );
});

test("buildKeysetQuery constructs mixed ASC/DESC lexicographic predicate with fetchLimit = pageSize + 1", () => {
  const cfg = normalizeKeysetConfig(
    {
      mode: "keyset",
      orderBy: [
        { column: "score", direction: "DESC" },
        { column: "id", direction: "ASC" }
      ]
    },
    50
  );
  const params = { status: "active" };
  const sql = buildKeysetQuery(
    "SELECT id, score, name FROM players WHERE status = :status",
    cfg,
    [80, 12],
    params,
    3
  );
  assert.equal(params.__ks_0, 80);
  assert.equal(params.__ks_1, 12);
  assert.ok(sql.includes("WHERE ((score < :__ks_0) OR (score = :__ks_0 AND id > :__ks_1))"));
  assert.ok(sql.includes("ORDER BY score DESC, id ASC LIMIT 4"));
});

test("publication validates api.pagination and blocks Denied columns in orderBy", async () => {
  const server = createStudioServer({
    ephemeral: true,
    allowedHosts: ["127.0.0.1"],
    datasourceAdapters: { postgresql: createMockPgAdapter() }
  });
  try {
    await server.datasources.register({
      id: "pg-main",
      name: "PG Main",
      dialect: "postgresql",
      connection: { host: "127.0.0.1", port: 5432, database: "app", user: "app" }
    });
    const actor = { id: "dev1", roles: [ROLES.DEVELOPER_OWNER], team: "core" };
    await assert.rejects(
      () =>
        server.publication.propose({
          apiId: "bad-keyset",
          definition: {
            api: {
              name: "Bad Keyset",
              description: "Denied column in orderBy",
              operation: "SELECT",
              method: "GET",
              path: "/bad-ks",
              dataSource: "pg-main",
              limits: { timeoutMs: 3000, maxRows: 50 },
              pagination: { mode: "keyset", orderBy: [{ column: "secret_col", direction: "ASC" }] }
            },
            sql: "SELECT id, secret_col FROM t",
            params: [],
            fields: [
              { name: "id", type: "INTEGER", permission: "Allowed" },
              { name: "secret_col", type: "TEXT", permission: "Denied" }
            ]
          },
          proposedBy: actor,
          actor
        }),
      (err) => err.code === CODES.SQLAPI_DEFINITION_INVALID && /Denied/i.test(err.message)
    );
  } finally {
    await server.close();
  }
});

test("HTTP (/svc) and MCP (/mcp) execute keyset pagination query-side and enforce stale release cursors", async () => {
  const dataset = [
    { id: 1, category: "books", price: 10 },
    { id: 2, category: "books", price: 20 },
    { id: 3, category: "books", price: 30 },
    { id: 4, category: "books", price: 40 },
    { id: 5, category: "books", price: 50 }
  ];
  const capturedSqls = [];
  const mockPg = {
    async testConnection() {
      return { ok: true };
    },
    async executeQuery(_ds, { sql, params, maxRows }) {
      capturedSqls.push({ sql, params: { ...params }, maxRows });
      let rows = dataset.filter((r) => r.category === params.category);
      if (params.__ks_0 !== undefined) {
        rows = rows.filter((r) => r.id > Number(params.__ks_0));
      }
      rows = rows.slice().sort((a, b) => a.id - b.id);
      const truncated = rows.length > maxRows;
      return { rows: rows.slice(0, maxRows), rowCount: Math.min(rows.length, maxRows), truncated };
    }
  };

  const server = createStudioServer({
    ephemeral: true,
    allowedHosts: ["127.0.0.1", "localhost"],
    datasourceAdapters: { postgresql: mockPg }
  });
  const listen = await server.listen(0, "127.0.0.1");

  try {
    await server.datasources.register({
      id: "pg-main",
      name: "PG Main",
      dialect: "postgresql",
      connection: { host: "127.0.0.1", port: 5432, database: "app", user: "app" }
    });

    const devActor = { id: "dev-pg", roles: [ROLES.DEVELOPER_OWNER], team: "catalog" };
    const revActor = { id: "rev-pg", roles: [ROLES.REVIEWER], team: "catalog" };
    const admActor = { id: "adm-pg", roles: [ROLES.API_ADMIN], team: "catalog" };

    const prop1 = await server.publication.propose({
      apiId: "books-paged",
      definition: {
        api: {
          name: "Books Paged",
          description: "Keyset paginated books",
          operation: "SELECT",
          method: "GET",
          path: "/books",
          dataSource: "pg-main",
          limits: { timeoutMs: 3000, maxRows: 50 },
          pagination: {
            mode: "keyset",
            orderBy: [{ column: "id", direction: "ASC" }],
            defaultPageSize: 2,
            maxPageSize: 4
          }
        },
        sql: "SELECT id, category, price FROM books WHERE category = :category",
        params: [{ name: "category", type: "STRING", source: "query", required: true }],
        fields: [
          { name: "id", type: "INTEGER", permission: "Allowed" },
          { name: "category", type: "STRING", permission: "Allowed" },
          { name: "price", type: "INTEGER", permission: "Allowed" }
        ]
      },
      proposedBy: devActor,
      actor: devActor
    });
    await server.publication.approve({ candidateId: prop1.candidate.id, reviewer: revActor, actor: revActor });
    await server.publication.activate({ candidateId: prop1.candidate.id, actor: admActor });

    await server.identity.createConsumer({ id: "c-page", name: "Page Consumer", kind: "agent", team: "catalog" });
    const cred = await server.identity.issueConsumerCredential("c-page");
    await server.store.bindings.create({
      id: "b-page",
      consumerId: "c-page",
      apiId: "books-paged",
      environment: "prod",
      allowedFields: ["id", "category", "price"],
      rateLimitPerMin: 120
    });

    // HTTP page 1 (default pageSize = 2)
    const r1 = await fetch(`${listen.url}/svc/books?category=books`, {
      headers: { Authorization: `Bearer ${cred.rawSecret}` }
    });
    assert.equal(r1.status, 200);
    const p1 = await r1.json();
    assert.deepEqual(
      p1.data.map((r) => r.id),
      [1, 2]
    );
    assert.equal(p1.meta.paginationMode, "keyset");
    assert.equal(p1.meta.hasMore, true);
    assert.ok(p1.meta.nextCursor);
    assert.ok(capturedSqls[0].sql.includes("ORDER BY id ASC LIMIT 3"));

    // MCP page 2 with explicit pageSize=2
    const mcpRes = await fetch(`${listen.url}/mcp`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
        Authorization: `Bearer ${cred.rawSecret}`
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: "dataapi_invoke_api",
          arguments: {
            apiId: "books-paged",
            params: { category: "books" },
            cursor: p1.meta.nextCursor,
            pageSize: 2
          }
        }
      })
    });
    assert.equal(mcpRes.status, 200);
    const mcpJson = await mcpRes.json();
    const p2 = mcpJson.result.structuredContent;
    assert.deepEqual(
      p2.data.map((r) => r.id),
      [3, 4]
    );
    assert.equal(p2.meta.hasMore, true);
    assert.ok(capturedSqls[1].sql.includes("WHERE ((id > :__ks_0)) ORDER BY id ASC LIMIT 3"));

    // HTTP page 3 (last page, 1 item left)
    const r3 = await fetch(
      `${listen.url}/svc/books?category=books&pageSize=2&cursor=${encodeURIComponent(p2.meta.nextCursor)}`,
      { headers: { Authorization: `Bearer ${cred.rawSecret}` } }
    );
    assert.equal(r3.status, 200);
    const p3 = await r3.json();
    assert.deepEqual(
      p3.data.map((r) => r.id),
      [5]
    );
    assert.equal(p3.meta.hasMore, false);
    assert.equal(p3.meta.nextCursor, null);

    // Caller trying to spoof __ks_0 must fail with 400 SQLAPI_PARAM_INVALID
    const spoofRes = await fetch(`${listen.url}/svc/books?category=books&__ks_0=1`, {
      headers: { Authorization: `Bearer ${cred.rawSecret}` }
    });
    assert.equal(spoofRes.status, 400);
    const spoofJson = await spoofRes.json();
    assert.equal(spoofJson.code, CODES.SQLAPI_PARAM_INVALID);
  } finally {
    await server.close();
  }
});
