#!/usr/bin/env node
"use strict";

const { performance } = require("node:perf_hooks");

process.env.DATAAPI_SECRET_KEY = process.env.DATAAPI_SECRET_KEY || "bench_secret_key_strictly_32bytes_ok";
process.env.DATAAPI_PARAM_HASH_KEY = process.env.DATAAPI_PARAM_HASH_KEY || "bench_param_hash_key_strictly_32_b";

const { analyzeSql, validateConsumptionSql } = require("../../src/kernel/sql");
const { checkSafePattern } = require("../../src/kernel/safe-pattern");
const { compileCapabilityIR, projectMcpTool } = require("../../src/core/contract");
const { createMemoryStore } = require("../../src/server/store");
const { createExecutionService } = require("../../src/server/execution");
const { createHttpConsumerHandler } = require("../../src/surfaces/http-consumer/routes.ts");

function benchSync(name, iterations, fn) {
  for (let i = 0; i < Math.min(50, iterations); i++) fn(i);
  const t0 = performance.now();
  for (let i = 0; i < iterations; i++) fn(i);
  const ms = performance.now() - t0;
  const opsPerSec = Math.round((iterations * 1000) / Math.max(ms, 0.001));
  const usPerOp = Number(((ms * 1000) / iterations).toFixed(2));
  return { name, iterations, totalMs: Number(ms.toFixed(2)), opsPerSec, usPerOp };
}

async function benchAsync(name, iterations, fn) {
  for (let i = 0; i < Math.min(20, iterations); i++) await fn(i);
  const t0 = performance.now();
  for (let i = 0; i < iterations; i++) await fn(i);
  const ms = performance.now() - t0;
  const opsPerSec = Math.round((iterations * 1000) / Math.max(ms, 0.001));
  const usPerOp = Number(((ms * 1000) / iterations).toFixed(2));
  return { name, iterations, totalMs: Number(ms.toFixed(2)), opsPerSec, usPerOp };
}

async function main() {
  const results = [];

  // 1. sql-analyze: analyzeSql + validateConsumptionSql across PG & MySQL queries
  const pgSql =
    "SELECT id, account_no, balance, updated_at FROM customer_accounts WHERE customer_id = :customerId AND status = 'ACTIVE' ORDER BY updated_at DESC LIMIT 50";
  const mysqlSql =
    "SELECT order_id, sku, qty, total_cents FROM orders WHERE tenant_id = :tenantId AND state = 'PAID' ORDER BY created_at DESC LIMIT 25";
  const sqlParams = [{ name: "customerId", type: "UUID", required: true }];
  const sqlFields = [
    { name: "id", type: "UUID", permission: "Allowed" },
    { name: "account_no", type: "TEXT", permission: "Allowed" },
    { name: "balance", type: "NUMERIC", permission: "Allowed" },
    { name: "updated_at", type: "TEXT", permission: "Allowed" }
  ];
  results.push(
    benchSync("sql-analyze", 1000, (i) => {
      if (i % 2 === 0) {
        analyzeSql(pgSql, { dialect: "postgresql" });
        validateConsumptionSql(pgSql, { dialect: "postgresql", params: sqlParams, fields: sqlFields });
      } else {
        analyzeSql(mysqlSql, { dialect: "mysql" });
      }
    })
  );

  // 2. safe-pattern: anchored alphanumeric/UUID-like pattern
  results.push(
    benchSync("safe-pattern", 5000, (i) => {
      checkSafePattern("^[A-Za-z0-9_-]{4,32}$", i % 2 === 0 ? "ORD_2026_001928" : "SKU-ABC-9981");
    })
  );

  // 3. svc-routing: 200 published APIs in memory store, dispatching static & parametric routes
  const routingStore = createMemoryStore({ secretKey: process.env.DATAAPI_SECRET_KEY });
  for (let i = 0; i < 200; i++) {
    const apiId = `api-route-${i}`;
    const isParam = i % 2 === 1;
    const def = {
      api: {
        name: `Route ${i}`,
        kind: "sql-read",
        operation: "SELECT",
        method: "GET",
        path: isParam ? `/v1/group${i}/items/{itemId}` : `/v1/group${i}/summary`,
        dataSource: "pg-main",
        limits: { timeoutMs: 2000, maxRows: 50 }
      },
      sql: "SELECT id, name FROM items WHERE id = :itemId",
      params: isParam ? [{ name: "itemId", type: "TEXT", source: "path", required: true }] : [],
      fields: [
        { name: "id", type: "TEXT", permission: "Allowed" },
        { name: "name", type: "TEXT", permission: "Allowed" }
      ]
    };
    await routingStore.apis.upsert({ id: apiId, name: def.api.name, ownerTeam: "core", activeReleaseNo: 1 });
    await routingStore.releases.create({
      apiId,
      releaseNo: 1,
      definition: def,
      definitionHash: `hash-${i}`,
      environment: "prod"
    });
    if (routingStore.activations && typeof routingStore.activations.set === "function") {
      await routingStore.activations.set({ apiId, environment: "prod", releaseNo: 1, activatedBy: "bench" });
    }
  }
  const routeHandler = createHttpConsumerHandler({
    store: routingStore,
    identity: { async authenticateConsumer() { return { consumerId: "c1" }; } },
    execution: { async execute(input) { return { data: [{ ok: true }], meta: { api: input.apiId } }; } },
    config: { limits: {} },
    openApiValidator: { async validate() { return { valid: true }; }, version: () => "bench" }
  });
  const staticCtx = {
    req: { method: "GET", headers: { authorization: "Bearer dapi_bench" } },
    reqUrl: new URL("http://127.0.0.1/svc/v1/group198/summary"),
    pathname: "/svc/v1/group198/summary",
    query: {},
    sendResponse() {}
  };
  const paramCtx = {
    req: { method: "GET", headers: { authorization: "Bearer dapi_bench" } },
    reqUrl: new URL("http://127.0.0.1/svc/v1/group199/items/item-42"),
    pathname: "/svc/v1/group199/items/item-42",
    query: {},
    sendResponse() {}
  };
  results.push(
    await benchAsync("svc-routing", 600, async (i) => {
      await routeHandler(i % 2 === 0 ? staticCtx : paramCtx);
    })
  );

  // 4. capability-ir: compileCapabilityIR + projectMcpTool
  const irRelease = {
    apiId: "customer-balances",
    releaseNo: 1,
    environment: "prod",
    definition: {
      api: {
        name: "Customer Balances",
        description: "Fetch account balances for a customer",
        kind: "sql-read",
        operation: "SELECT",
        method: "GET",
        path: "/v1/customers/{customerId}/balances",
        dataSource: "pg-main",
        toolset: "finance",
        limits: { timeoutMs: 3000, maxRows: 100, maxResponseBytes: 65536 }
      },
      sql: pgSql,
      params: [{ name: "customerId", type: "UUID", source: "path", required: true, description: "Customer UUID" }],
      fields: [
        { name: "id", type: "UUID", permission: "Allowed" },
        { name: "account_no", type: "TEXT", permission: "Allowed", mask: "partial" },
        { name: "balance", type: "NUMERIC", permission: "Allowed" },
        { name: "secret_note", type: "TEXT", permission: "Denied" }
      ]
    }
  };
  results.push(
    benchSync("capability-ir", 3000, () => {
      const ir = compileCapabilityIR("customer-balances", irRelease);
      projectMcpTool(ir, ["id", "account_no", "balance"]);
    })
  );

  // 5. execution-hot-path: full ExecutionService.execute()
  const execStore = createMemoryStore({ secretKey: process.env.DATAAPI_SECRET_KEY });
  await execStore.apis.upsert({ id: "customer-balances", name: "Customer Balances", ownerTeam: "core", activeReleaseNo: 1 });
  await execStore.releases.create({
    apiId: "customer-balances",
    releaseNo: 1,
    definition: irRelease.definition,
    definitionHash: "hash-exec-1",
    environment: "prod"
  });
  await execStore.consumers.create({ id: "cons-bench", name: "Bench App", kind: "agent", team: "core" });
  await execStore.bindings.create({
    id: "bind-bench",
    consumerId: "cons-bench",
    apiId: "customer-balances",
    environment: "prod",
    allowedFields: ["id", "account_no", "balance"],
    rateLimitPerMin: 1_000_000
  });
  const sampleRows = Array.from({ length: 20 }, (_, idx) => ({
    id: `550e8400-e29b-41d4-a716-4466554400${String(idx).padStart(2, "0")}`,
    account_no: `62220200001234${String(idx).padStart(4, "0")}`,
    balance: (1000 + idx * 12.5).toFixed(2)
  }));
  const execution = createExecutionService({
    store: execStore,
    identity: {
      async authenticateConsumer() {
        return { consumerId: "cons-bench", consumerName: "Bench App", consumerKind: "agent", credentialId: "cred-1" };
      }
    },
    datasources: {
      async get() {
        return { id: "pg-main", dialect: "postgresql", environment: "prod" };
      },
      async executeQuery() {
        return { rows: sampleRows, rowCount: sampleRows.length, truncated: false };
      }
    },
    paramHashKey: process.env.DATAAPI_PARAM_HASH_KEY
  });

  results.push(
    await benchAsync("execution-hot-path", 1500, async (i) => {
      await execution.execute({
        credentialToken: "dapi_bench",
        apiId: "customer-balances",
        params: { customerId: "550e8400-e29b-41d4-a716-446655440000" },
        requestedFields: ["id", "account_no", "balance"],
        environment: "prod",
        channel: "http",
        agentSessionId: i % 5 === 0 ? `sess-${i}` : undefined,
        maxResponseBytes: 65536
      });
    })
  );

  console.log(JSON.stringify({ timestamp: new Date().toISOString(), node: process.version, results }, null, 2));
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
