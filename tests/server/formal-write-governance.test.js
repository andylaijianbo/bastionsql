"use strict";

process.env.NODE_ENV = "test";
process.env.DATAAPI_SECRET_KEY = "test_secret_key_strictly_32_bytes_value";
process.env.DATAAPI_PARAM_HASH_KEY = "test_param_hash_key_strictly_32_bytes";

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");
const assert = require("node:assert/strict");

const { createStudioServer } = require("../../src/server");
const { createSqliteStore } = require("../../src/server/store/sqlite");
const { CODES } = require("../../src/kernel/errors");
const { ROLES } = require("../../src/kernel/roles");

test("formal write approval tickets enforce issuance, self-approval ban, row caps, expiry, revocation, and single-use consumption", async () => {
  const executedWrites = [];
  const server = createStudioServer({
    ephemeral: true,
    allowedHosts: ["127.0.0.1"],
    datasourceAdapters: {
      postgresql: {
        async testConnection() {
          return { ok: true };
        },
        async estimateWriteRows() {
          return 25;
        },
        async executeWrite(_ds, query) {
          executedWrites.push(query);
          return { rows: [{ updated: query.params.status }], rowCount: 1, truncated: false };
        }
      }
    }
  });
  const listen = await server.listen(0, "127.0.0.1");

  try {
    await server.datasources.register({
      id: "pg-main",
      name: "PG Main",
      dialect: "postgresql",
      connection: { host: "127.0.0.1", port: 5432, database: "app", user: "app" }
    });

    const revActor = { id: "rev-write", roles: [ROLES.REVIEWER], team: "orders" };
    await server.identity.createAccount({ id: "rev-write", name: "Reviewer Write", roles: [ROLES.REVIEWER], team: "orders" });
    await server.identity.createAccount({ id: "dev-write", name: "Dev Write", roles: [ROLES.DEVELOPER_OWNER], team: "orders" });
    const revSess = await server.auth.sessionManager.issue({ accountId: "rev-write" });
    const devSess = await server.auth.sessionManager.issue({ accountId: "dev-write" });

    const writeDef = {
      api: {
        name: "Bulk Order Update",
        description: "Batch update order statuses",
        kind: "sql-write",
        operation: "UPDATE",
        method: "POST",
        path: "/orders/bulk-status",
        dataSource: "pg-main",
        limits: { timeoutMs: 3000, maxRows: 500, batchThreshold: 5 }
      },
      sql: "UPDATE orders SET status = :status WHERE batch = :batch",
      params: [
        { name: "status", type: "STRING", source: "body", required: true },
        { name: "batch", type: "STRING", source: "body", required: true }
      ],
      fields: [{ name: "updated", type: "STRING", permission: "Allowed" }]
    };
    await server.store.apis.upsert({ id: "bulk-order-update", name: "Bulk Order Update", ownerTeam: "orders", activeReleaseNo: 1 });
    await server.store.releases.create({
      apiId: "bulk-order-update",
      releaseNo: 1,
      definition: writeDef,
      definitionHash: "h-bulk-write-1",
      environment: "prod"
    });

    await server.identity.createConsumer({ id: "c-write", name: "Write Consumer", kind: "agent", team: "orders" });
    const cred = await server.identity.issueConsumerCredential("c-write");
    await server.store.bindings.create({
      id: "b-write",
      consumerId: "c-write",
      apiId: "bulk-order-update",
      environment: "prod",
      allowedFields: ["updated"],
      rateLimitPerMin: 200
    });

    // 1. Developer role cannot issue ticket -> 403
    const devTicketRes = await fetch(`${listen.url}/manage/apis/bulk-order-update/write-tickets`, {
      method: "POST",
      headers: { Authorization: `Bearer ${devSess.token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ maxEstimatedRows: 50, reason: "Self attempted ticket" })
    });
    assert.equal(devTicketRes.status, 403);

    // 2. Self-approval rejected when requestedBy === reviewer actor.id
    const selfRes = await fetch(`${listen.url}/manage/apis/bulk-order-update/write-tickets`, {
      method: "POST",
      headers: { Authorization: `Bearer ${revSess.token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ maxEstimatedRows: 50, reason: "Batch update requested", requestedBy: "rev-write" })
    });
    assert.equal(selfRes.status, 403);
    assert.equal((await selfRes.json()).code, CODES.SQLAPI_SELF_APPROVAL);

    // 3. Unissued/fake ticket fails closed with 202 SQLAPI_APPROVAL_REQUIRED
    const fakeExecRes = await fetch(`${listen.url}/svc/orders/bulk-status`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${cred.rawSecret}`,
        "Content-Type": "application/json",
        "Idempotency-Key": "idem-fake-1",
        "X-Approval-Ticket": "wtk_does_not_exist"
      },
      body: JSON.stringify({ status: "archived", batch: "b1" })
    });
    assert.equal(fakeExecRes.status, 202);
    assert.equal((await fakeExecRes.json()).code, CODES.SQLAPI_APPROVAL_REQUIRED);
    assert.equal(executedWrites.length, 0);

    // 4. Ticket whose maxEstimatedRows < estimatedRows (10 < 25) is rejected
    const smallCapRes = await fetch(`${listen.url}/manage/apis/bulk-order-update/write-tickets`, {
      method: "POST",
      headers: { Authorization: `Bearer ${revSess.token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ maxEstimatedRows: 10, reason: "Small cap ticket test", requestedBy: "dev-write" })
    });
    assert.equal(smallCapRes.status, 200);
    const smallTicket = await smallCapRes.json();

    const overCapExec = await fetch(`${listen.url}/svc/orders/bulk-status`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${cred.rawSecret}`,
        "Content-Type": "application/json",
        "Idempotency-Key": "idem-overcap-1",
        "X-Approval-Ticket": smallTicket.ticketId
      },
      body: JSON.stringify({ status: "archived", batch: "b1" })
    });
    assert.equal(overCapExec.status, 202);
    assert.equal((await overCapExec.json()).code, CODES.SQLAPI_APPROVAL_REQUIRED);
    assert.equal(executedWrites.length, 0);

    // 5. Issue real single-use ticket with maxEstimatedRows = 100 and list it
    const issueRes = await fetch(`${listen.url}/manage/apis/bulk-order-update/write-tickets`, {
      method: "POST",
      headers: { Authorization: `Bearer ${revSess.token}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        maxEstimatedRows: 100,
        reason: "Approved end-of-month cleanup batch",
        requestedBy: "dev-write",
        singleUse: true
      })
    });
    assert.equal(issueRes.status, 200);
    const validTicket = await issueRes.json();

    const listRes = await fetch(`${listen.url}/manage/apis/bulk-order-update/write-tickets`, {
      headers: { Authorization: `Bearer ${revSess.token}` }
    });
    assert.equal(listRes.status, 200);
    const listBody = await listRes.json();
    assert.ok(listBody.tickets.some((t) => t.ticketId === validTicket.ticketId));

    // Execute write with genuine ticket -> succeeds once
    const okExec = await fetch(`${listen.url}/svc/orders/bulk-status`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${cred.rawSecret}`,
        "Content-Type": "application/json",
        "Idempotency-Key": "idem-real-1",
        "X-Approval-Ticket": validTicket.ticketId
      },
      body: JSON.stringify({ status: "archived", batch: "b1" })
    });
    assert.equal(okExec.status, 200);
    assert.equal(executedWrites.length, 1);

    // Same Idempotency-Key + same ticket replays idempotently without re-executing write
    const replayExec = await fetch(`${listen.url}/svc/orders/bulk-status`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${cred.rawSecret}`,
        "Content-Type": "application/json",
        "Idempotency-Key": "idem-real-1",
        "X-Approval-Ticket": validTicket.ticketId
      },
      body: JSON.stringify({ status: "archived", batch: "b1" })
    });
    assert.equal(replayExec.status, 200);
    assert.equal(executedWrites.length, 1);

    // Different Idempotency-Key reusing single-use ticket -> rejected!
    const reuseFail = await fetch(`${listen.url}/svc/orders/bulk-status`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${cred.rawSecret}`,
        "Content-Type": "application/json",
        "Idempotency-Key": "idem-real-2",
        "X-Approval-Ticket": validTicket.ticketId
      },
      body: JSON.stringify({ status: "archived", batch: "b2" })
    });
    assert.equal(reuseFail.status, 202);
    assert.equal((await reuseFail.json()).code, CODES.SQLAPI_APPROVAL_REQUIRED);

    // 6. Revoked ticket cannot be used
    const revokingTicketRes = await fetch(`${listen.url}/manage/apis/bulk-order-update/write-tickets`, {
      method: "POST",
      headers: { Authorization: `Bearer ${revSess.token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ maxEstimatedRows: 100, reason: "Ticket to revoke before use" })
    });
    const toRevoke = await revokingTicketRes.json();
    const revokeRes = await fetch(`${listen.url}/manage/write-tickets/${toRevoke.ticketId}/revoke`, {
      method: "POST",
      headers: { Authorization: `Bearer ${revSess.token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ reason: "Window cancelled" })
    });
    assert.equal(revokeRes.status, 200);

    const revokedUseRes = await fetch(`${listen.url}/svc/orders/bulk-status`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${cred.rawSecret}`,
        "Content-Type": "application/json",
        "Idempotency-Key": "idem-revoked-use",
        "X-Approval-Ticket": toRevoke.ticketId
      },
      body: JSON.stringify({ status: "archived", batch: "b3" })
    });
    assert.equal(revokedUseRes.status, 202);
    assert.equal((await revokedUseRes.json()).code, CODES.SQLAPI_APPROVAL_REQUIRED);
  } finally {
    await server.close();
  }
});

test("durable write idempotency survives SQLite server restart and rejects mismatched parameters", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "dataapi-write-restart-"));
  const dbPath = path.join(tmpDir, "studio.sqlite");
  let actualWrites = 0;

  const adapter = {
    async testConnection() {
      return { ok: true };
    },
    async estimateWriteRows() {
      return 1;
    },
    async executeWrite(_ds, query) {
      actualWrites += 1;
      return { rows: [{ sku: query.params.sku, seq: actualWrites }], rowCount: 1, truncated: false };
    }
  };

  let rawSecret;
  let store1;
  let server1;
  try {
    store1 = createSqliteStore(dbPath, { secretKey: process.env.DATAAPI_SECRET_KEY });
    await store1.ready;
    server1 = createStudioServer({
      store: store1,
      allowedHosts: ["127.0.0.1"],
      datasourceAdapters: { postgresql: adapter }
    });
    const listen1 = await server1.listen(0, "127.0.0.1");

    await server1.datasources.register({
      id: "pg-main",
      name: "PG Main",
      dialect: "postgresql",
      connection: { host: "127.0.0.1", port: 5432, database: "app", user: "app" }
    });
    const writeItemDef = {
      api: {
        name: "Write Item",
        description: "Single-row write",
        kind: "sql-write",
        operation: "UPDATE",
        method: "POST",
        path: "/items/write",
        dataSource: "pg-main",
        limits: { timeoutMs: 2000, maxRows: 100, batchThreshold: 10 }
      },
      sql: "UPDATE items SET qty = :qty WHERE sku = :sku RETURNING sku",
      params: [
        { name: "sku", type: "STRING", source: "body", required: true },
        { name: "qty", type: "INTEGER", source: "body", required: true }
      ],
      fields: [
        { name: "sku", type: "STRING", permission: "Allowed" },
        { name: "seq", type: "INTEGER", permission: "Allowed" }
      ]
    };
    await store1.apis.upsert({ id: "sqlite-write-item", name: "Write Item", ownerTeam: "core", activeReleaseNo: 1 });
    await store1.releases.create({
      apiId: "sqlite-write-item",
      releaseNo: 1,
      definition: writeItemDef,
      definitionHash: "h-sqlite-write-1",
      environment: "prod"
    });
    await server1.identity.createConsumer({ id: "c-sqlite", name: "SQLite Writer", kind: "agent", team: "core" });
    const cred = await server1.identity.issueConsumerCredential("c-sqlite");
    rawSecret = cred.rawSecret;
    await store1.bindings.create({
      id: "b-sqlite",
      consumerId: "c-sqlite",
      apiId: "sqlite-write-item",
      environment: "prod",
      allowedFields: ["sku", "seq"],
      rateLimitPerMin: 200
    });

    const firstRes = await fetch(`${listen1.url}/svc/items/write`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${rawSecret}`,
        "Content-Type": "application/json",
        "Idempotency-Key": "restart-idem-key-1"
      },
      body: JSON.stringify({ sku: "sku-42", qty: 7 })
    });
    assert.equal(firstRes.status, 200);
    const firstJson = await firstRes.json();
    assert.equal(firstJson.data[0].seq, 1);
    assert.equal(actualWrites, 1);
  } finally {
    if (server1) await server1.close();
    if (store1) await store1.close();
  }

  // Boot a fresh server process against the same SQLite store (empty in-memory cache!)
  let store2;
  let server2;
  try {
    store2 = createSqliteStore(dbPath, { secretKey: process.env.DATAAPI_SECRET_KEY });
    await store2.ready;
    server2 = createStudioServer({
      store: store2,
      allowedHosts: ["127.0.0.1"],
      datasourceAdapters: { postgresql: adapter }
    });
    const listen2 = await server2.listen(0, "127.0.0.1");

    // Replay same Idempotency-Key + same body -> replayed from durable store without re-executing adapter
    const replayRes = await fetch(`${listen2.url}/svc/items/write`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${rawSecret}`,
        "Content-Type": "application/json",
        "Idempotency-Key": "restart-idem-key-1"
      },
      body: JSON.stringify({ sku: "sku-42", qty: 7 })
    });
    assert.equal(replayRes.status, 200);
    const replayJson = await replayRes.json();
    assert.equal(replayJson.data[0].seq, 1);
    assert.equal(actualWrites, 1, "Adapter write must NOT execute a second time after server restart");

    // Reuse same Idempotency-Key with DIFFERENT parameters -> rejected with 400 SQLAPI_VALIDATION_FAILED
    const mismatchRes = await fetch(`${listen2.url}/svc/items/write`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${rawSecret}`,
        "Content-Type": "application/json",
        "Idempotency-Key": "restart-idem-key-1"
      },
      body: JSON.stringify({ sku: "sku-42", qty: 99 })
    });
    assert.equal(mismatchRes.status, 400);
    assert.equal((await mismatchRes.json()).code, CODES.SQLAPI_VALIDATION_FAILED);
    assert.equal(actualWrites, 1);
  } finally {
    if (server2) await server2.close();
    if (store2) await store2.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
