"use strict";

process.env.NODE_ENV = "test";
process.env.DATAAPI_SECRET_KEY = process.env.DATAAPI_SECRET_KEY || "dataapi-pg-write-gov-secret-32b";
process.env.DATAAPI_PARAM_HASH_KEY = process.env.DATAAPI_PARAM_HASH_KEY || "dataapi-pg-write-gov-param-32b";

const crypto = require("node:crypto");
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { createStudioServer } = require("../../src/server");
const { createPostgresStore } = require("../../src/server/store/postgres");
const { CODES } = require("../../src/kernel/errors");
const { ROLES } = require("../../src/kernel/roles");
const { getTestPostgresConnection, pgClientConfig, withTestSchema } = require("./helpers/postgres");

const connection = getTestPostgresConnection();
const allowedHosts = [connection.host, "127.0.0.1"];

const DEV_ACTOR = { id: "pg-wg-dev", roles: [ROLES.DEVELOPER_OWNER], team: "inventory" };
const REV_ACTOR = { id: "pg-wg-rev", roles: [ROLES.REVIEWER], team: "inventory" };
const ADM_ACTOR = { id: "pg-wg-adm", roles: [ROLES.API_ADMIN], team: "inventory" };

test("PG integration: multi-instance formal write verifies approval ticket on Server A and replays durable idempotency cleanly on Server B", async () => {
  await withTestSchema(connection, async ({ schema, executor }) => {
    const targetTable = `inv_write_${crypto.randomBytes(4).toString("hex")}`;
    await executor.query(`
      CREATE TABLE "${schema}"."${targetTable}" (
        id INTEGER PRIMARY KEY,
        bucket TEXT NOT NULL,
        qty INTEGER NOT NULL
      )
    `);
    await executor.query(`
      INSERT INTO "${schema}"."${targetTable}" (id, bucket, qty) VALUES
        (1, 'east', 10),
        (2, 'east', 20),
        (3, 'west', 30)
    `);

    let storeA = null;
    let storeB = null;
    let serverA = null;
    let serverB = null;
    try {
      storeA = createPostgresStore({ schema, pool: pgClientConfig(connection), max: 3 });
      storeB = createPostgresStore({ schema, pool: pgClientConfig(connection), max: 3 });
      await storeA.ready;
      await storeB.ready;

      serverA = createStudioServer({
        store: storeA,
        allowedHosts,
        config: {
          store: { type: "postgres", schema },
          cluster: { healthIntervalMs: 3600000, janitorIntervalMs: 3600000 }
        }
      });
      serverB = createStudioServer({
        store: storeB,
        allowedHosts,
        config: {
          store: { type: "postgres", schema },
          cluster: { healthIntervalMs: 3600000, janitorIntervalMs: 3600000 }
        }
      });

      const listenA = await serverA.listen(0, "127.0.0.1");
      const listenB = await serverB.listen(0, "127.0.0.1");

      await serverA.datasources.register({
        id: "pg-inv",
        name: "PG Inventory",
        dialect: "postgresql",
        connection: { connectionString: connection.url }
      });

      await serverA.identity.createAccount({
        id: "pg-wg-rev",
        name: "PG Reviewer",
        roles: [ROLES.REVIEWER],
        team: "inventory"
      });
      const revSess = await serverA.auth.sessionManager.issue({ accountId: "pg-wg-rev" });

      const writeDef = {
        api: {
          name: "Restock Bucket",
          description: "Increment inventory quantity by bucket",
          kind: "sql-write",
          operation: "UPDATE",
          method: "POST",
          path: "/inventory/restock",
          dataSource: "pg-inv",
          limits: { timeoutMs: 3000, maxRows: 100, batchThreshold: 1 }
        },
        sql: `UPDATE "${schema}"."${targetTable}" SET qty = qty + :delta WHERE bucket = :bucket RETURNING id, qty`,
        params: [
          { name: "bucket", type: "STRING", source: "body", required: true },
          { name: "delta", type: "INTEGER", source: "body", required: true }
        ],
        fields: [
          { name: "id", type: "INTEGER", permission: "Allowed" },
          { name: "qty", type: "INTEGER", permission: "Allowed" }
        ]
      };
      await storeA.apis.upsert({ id: "pg-restock-bucket", name: "Restock Bucket", ownerTeam: "inventory", activeReleaseNo: 1 });
      await storeA.releases.create({
        apiId: "pg-restock-bucket",
        releaseNo: 1,
        definition: writeDef,
        definitionHash: "h-pg-restock-1",
        environment: "prod"
      });

      await serverA.identity.createConsumer({ id: "c-pg-write", name: "PG Write Consumer", kind: "agent", team: "inventory" });
      const cred = await serverA.identity.issueConsumerCredential("c-pg-write");
      await storeA.bindings.create({
        id: "b-pg-write",
        consumerId: "c-pg-write",
        apiId: "pg-restock-bucket",
        environment: "prod",
        allowedFields: ["id", "qty"],
        rateLimitPerMin: 200
      });

      // 1. Unissued ticket fails closed with 202 SQLAPI_APPROVAL_REQUIRED
      const unissuedRes = await fetch(`${listenA.url}/svc/inventory/restock`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${cred.rawSecret}`,
          "Content-Type": "application/json",
          "Idempotency-Key": "pg-idem-1",
          "X-Approval-Ticket": "wtk_bogus_ticket"
        },
        body: JSON.stringify({ bucket: "east", delta: 5 })
      });
      assert.equal(unissuedRes.status, 202);
      assert.equal((await unissuedRes.json()).code, CODES.SQLAPI_APPROVAL_REQUIRED);

      // 2. Issue real approval ticket on Server A
      const ticketRes = await fetch(`${listenA.url}/manage/apis/pg-restock-bucket/write-tickets`, {
        method: "POST",
        headers: { Authorization: `Bearer ${revSess.token}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          maxEstimatedRows: 50,
          reason: "Approved regional inventory restock",
          requestedBy: DEV_ACTOR.id
        })
      });
      assert.equal(ticketRes.status, 200);
      const ticket = await ticketRes.json();

      // 3. Execute batch write on Server A -> mutates PG table once (east: 10->15, 20->25)
      const execA = await fetch(`${listenA.url}/svc/inventory/restock`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${cred.rawSecret}`,
          "Content-Type": "application/json",
          "Idempotency-Key": "pg-idem-1",
          "X-Approval-Ticket": ticket.ticketId
        },
        body: JSON.stringify({ bucket: "east", delta: 5 })
      });
      assert.equal(execA.status, 200);
      const jsonA = await execA.json();
      assert.deepEqual(
        jsonA.data.slice().sort((a, b) => a.id - b.id),
        [
          { id: 1, qty: 15 },
          { id: 2, qty: 25 }
        ]
      );

      // 4. Retry exact same Idempotency-Key + ticket on Server B (empty in-memory cache!) -> replayed, NOT incremented again!
      const execB = await fetch(`${listenB.url}/svc/inventory/restock`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${cred.rawSecret}`,
          "Content-Type": "application/json",
          "Idempotency-Key": "pg-idem-1",
          "X-Approval-Ticket": ticket.ticketId
        },
        body: JSON.stringify({ bucket: "east", delta: 5 })
      });
      assert.equal(execB.status, 200);
      const jsonB = await execB.json();
      assert.deepEqual(
        jsonB.data.slice().sort((a, b) => a.id - b.id),
        [
          { id: 1, qty: 15 },
          { id: 2, qty: 25 }
        ]
      );

      // Confirm database rows were mutated strictly ONCE
      const dbCheck = await executor.query(
        `SELECT id, qty FROM "${schema}"."${targetTable}" WHERE bucket = 'east' ORDER BY id ASC`
      );
      assert.deepEqual(dbCheck.rows, [
        { id: 1, qty: 15 },
        { id: 2, qty: 25 }
      ]);

      // 5. Same Idempotency-Key with different delta on Server B fails closed with 400 SQLAPI_VALIDATION_FAILED
      const conflictB = await fetch(`${listenB.url}/svc/inventory/restock`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${cred.rawSecret}`,
          "Content-Type": "application/json",
          "Idempotency-Key": "pg-idem-1",
          "X-Approval-Ticket": ticket.ticketId
        },
        body: JSON.stringify({ bucket: "east", delta: 99 })
      });
      assert.equal(conflictB.status, 400);
      assert.equal((await conflictB.json()).code, CODES.SQLAPI_VALIDATION_FAILED);
    } finally {
      if (serverB) await serverB.close();
      if (serverA) await serverA.close();
      if (storeB) await storeB.close();
      if (storeA) await storeA.close();
    }
  });
});
