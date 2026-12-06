"use strict";

const crypto = require("node:crypto");
const { DatabaseSync } = require("node:sqlite");
const { createStudioServer } = require("../server");
const { ROLES } = require("../kernel/roles");
const { CODES, KernelError } = require("../kernel/errors");
const { rewritePlaceholders } = require("../kernel/sql");
const { validateSingleWriteSql } = require("../server/datasource/write.ts");

function normalizeSqliteBindValue(val) {
  if (val === undefined || val === null) return null;
  if (typeof val === "boolean") return val ? 1 : 0;
  if (val instanceof Date) return val.toISOString();
  return val;
}

function createDemoSqliteAdapter() {
  const db = new DatabaseSync(":memory:");

  db.exec(`
    CREATE TABLE orders (
      order_id TEXT PRIMARY KEY,
      customer_id TEXT NOT NULL,
      department TEXT NOT NULL,
      region TEXT NOT NULL,
      status TEXT NOT NULL,
      amount REAL NOT NULL,
      internal_margin REAL NOT NULL,
      created_at TEXT NOT NULL
    );
    CREATE TABLE customers (
      customer_id TEXT PRIMARY KEY,
      full_name TEXT NOT NULL,
      contact_email TEXT NOT NULL,
      customer_tax_id TEXT NOT NULL,
      tier TEXT NOT NULL,
      region TEXT NOT NULL
    );
    CREATE TABLE inventory (
      sku TEXT PRIMARY KEY,
      product_name TEXT NOT NULL,
      warehouse TEXT NOT NULL,
      stock_qty INTEGER NOT NULL,
      updated_at TEXT NOT NULL
    );
  `);

  const insertOrder = db.prepare(
    "INSERT INTO orders (order_id, customer_id, department, region, status, amount, internal_margin, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)"
  );
  const seedOrders = [
    ["ord-1001", "cust-01", "sales", "cn-east", "paid", 1280.5, 0.34, "2026-12-01T08:00:00Z"],
    ["ord-1002", "cust-02", "sales", "cn-east", "paid", 640.0, 0.28, "2026-12-01T09:15:00Z"],
    ["ord-1003", "cust-03", "finance", "us-west", "paid", 3490.0, 0.41, "2026-12-02T10:30:00Z"],
    ["ord-1004", "cust-04", "sales", "us-west", "pending", 420.0, 0.22, "2026-12-02T14:20:00Z"],
    ["ord-1005", "cust-01", "sales", "cn-east", "paid", 990.0, 0.31, "2026-12-03T11:05:00Z"],
    ["ord-1006", "cust-02", "finance", "cn-east", "refunded", 215.0, 0.18, "2026-12-04T16:40:00Z"],
    ["ord-1007", "cust-03", "sales", "cn-east", "paid", 1850.0, 0.37, "2026-12-05T07:50:00Z"],
    ["ord-1008", "cust-04", "finance", "us-west", "pending", 760.0, 0.25, "2026-12-05T19:10:00Z"]
  ];
  for (const row of seedOrders) insertOrder.run(...row);

  const insertCustomer = db.prepare(
    "INSERT INTO customers (customer_id, full_name, contact_email, customer_tax_id, tier, region) VALUES (?, ?, ?, ?, ?, ?)"
  );
  for (const row of [
    ["cust-01", "Lin Wei", "lin.wei@acme-cn.example", "TAX-CN-90123", "enterprise", "cn-east"],
    ["cust-02", "Chen Min", "chen.min@acme-cn.example", "TAX-CN-90456", "growth", "cn-east"],
    ["cust-03", "Alex Rivera", "alex.r@acme-us.example", "TAX-US-88210", "enterprise", "us-west"],
    ["cust-04", "Sam Patel", "sam.p@acme-us.example", "TAX-US-77309", "starter", "us-west"]
  ]) {
    insertCustomer.run(...row);
  }

  const insertInv = db.prepare(
    "INSERT INTO inventory (sku, product_name, warehouse, stock_qty, updated_at) VALUES (?, ?, ?, ?, ?)"
  );
  for (const row of [
    ["SKU-GATEWAY-01", "Edge API Gateway Appliance", "shanghai-1", 42, "2026-12-05T12:00:00Z"],
    ["SKU-SENSOR-02", "Telemetry Probe Sensor", "shanghai-1", 120, "2026-12-05T12:00:00Z"],
    ["SKU-RACK-03", "Modular Compute Node", "oregon-2", 18, "2026-12-05T12:00:00Z"],
    ["SKU-KEY-04", "Hardware HSM Module", "oregon-2", 9, "2026-12-05T12:00:00Z"]
  ]) {
    insertInv.run(...row);
  }

  function listTablesMetadata(schemaFilter = null, tableFilter = null) {
    if (schemaFilter && schemaFilter !== "public") return [];
    const tblRows = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
      .all();
    const tables = [];
    for (const entry of tblRows) {
      const tableName = String(entry.name || "");
      if (tableFilter && tableName.toLowerCase() !== String(tableFilter).toLowerCase()) continue;
      const cols = db.prepare(`PRAGMA table_info("${tableName.replace(/"/g, '""')}")`).all();
      tables.push({
        schema: "public",
        name: tableName,
        type: "BASE TABLE",
        columns: cols.map((c, idx) => ({
          name: String(c.name),
          dataType: String(c.type || "TEXT").toLowerCase(),
          nullable: Number(c.notnull) === 0,
          defaultValue: c.dflt_value ?? null,
          ordinalPosition: idx + 1
        }))
      });
    }
    return tables;
  }

  return {
    db,
    async testConnection() {
      return { ok: true, message: "Demo SQLite in-memory database connected" };
    },
    async introspectSchema(_ds, { schema = null, table = null } = {}) {
      return {
        tables: listTablesMetadata(schema, table),
        truncated: false
      };
    },
    async executeQuery(_ds, { sql, params = {}, maxRows = 1000 }) {
      if (/\binformation_schema\.columns\b/i.test(sql)) {
        const tables = listTablesMetadata(params.schema || null, params.table || null);
        const flatRows = [];
        for (const t of tables) {
          for (const c of t.columns) {
            flatRows.push({
              table_schema: t.schema,
              table_name: t.name,
              column_name: c.name,
              data_type: c.dataType,
              is_nullable: c.nullable ? "YES" : "NO",
              column_default: c.defaultValue,
              ordinal_position: c.ordinalPosition
            });
          }
        }
        const clipped = flatRows.slice(0, maxRows);
        return { rows: clipped, rowCount: clipped.length, truncated: flatRows.length > maxRows, driverSql: sql };
      }

      if (
        /^\s*(INSERT|UPDATE|DELETE|DROP|ALTER|CREATE|TRUNCATE)\b/i.test(sql.trim()) ||
        /\bWITH\s+.*\b(INSERT|UPDATE|DELETE)\s+/i.test(sql)
      ) {
        throw new KernelError(CODES.SQLAPI_EXECUTION_FAILED, "Write statement rejected by read-only demo adapter");
      }

      const { sql: driverSql, paramMap } = rewritePlaceholders(sql, "mysql");
      const values = paramMap.map((entry) => normalizeSqliteBindValue(params[entry.name]));
      const allRows = db.prepare(driverSql).all(...values);
      const truncated = allRows.length > maxRows;
      const rows = truncated ? allRows.slice(0, maxRows) : allRows;
      return {
        rows,
        rowCount: rows.length,
        truncated,
        driverSql
      };
    },
    async estimateWriteRows(_ds, { sql }) {
      validateSingleWriteSql(sql, "postgresql");
      return /\bWHERE\b/i.test(sql) ? 1 : 10;
    },
    async executeWrite(_ds, { sql, params = {}, maxRows = 1000, idempotencyKey = "", approvalTicketId = "" }) {
      const validated = validateSingleWriteSql(sql, "postgresql");
      const { sql: driverSql, paramMap } = rewritePlaceholders(validated.sql, "mysql");
      const values = paramMap.map((entry) => normalizeSqliteBindValue(params[entry.name]));
      let rows = [];
      let rowCount = 0;
      if (/\bRETURNING\b/i.test(driverSql)) {
        const returned = db.prepare(driverSql).all(...values);
        rowCount = returned.length;
        rows = returned.slice(0, maxRows);
      } else {
        const info = db.prepare(driverSql).run(...values);
        rowCount = Number(info?.changes ?? 0);
      }
      return {
        rows,
        rowCount,
        truncated: rows.length >= maxRows && rowCount > maxRows,
        driverSql,
        metadata: {
          idempotencyKey: typeof idempotencyKey === "string" && idempotencyKey.trim() ? idempotencyKey.trim() : null,
          approvalTicketId:
            typeof approvalTicketId === "string" && approvalTicketId.trim() ? approvalTicketId.trim() : null,
          replayed: false
        }
      };
    },
    close() {
      db.close();
    }
  };
}

async function startDemoServer({ host = "127.0.0.1", port = 4174, quiet = false } = {}) {
  const demoEnv = {
    ...process.env,
    NODE_ENV: process.env.NODE_ENV || "development",
    DATAAPI_DEV_INSECURE: "1",
    DATAAPI_SECRET_KEY: process.env.DATAAPI_SECRET_KEY || `demo_secret_${crypto.randomBytes(16).toString("hex")}`,
    DATAAPI_PARAM_HASH_KEY: process.env.DATAAPI_PARAM_HASH_KEY || `demo_hash_${crypto.randomBytes(16).toString("hex")}`
  };

  const sqliteAdapter = createDemoSqliteAdapter();
  const server = createStudioServer({
    ephemeral: true,
    isDevInsecure: true,
    allowedHosts: ["127.0.0.1", "localhost"],
    datasourceAdapters: { postgresql: sqliteAdapter },
    env: demoEnv,
    ...(quiet ? { logSink: () => {} } : {})
  });

  const adminActor = { id: "demo-admin", roles: [ROLES.PLATFORM_ADMIN, ROLES.DEVELOPER_OWNER], team: "commerce" };
  const reviewerActor = { id: "demo-reviewer", roles: [ROLES.REVIEWER, ROLES.API_ADMIN], team: "commerce" };

  try {
    await server.datasources.register({
      id: "demo-commerce",
      name: "Demo Commerce DB (SQLite)",
      dialect: "postgresql",
      environment: "prod",
      connection: { host: "127.0.0.1", database: "demo_commerce" },
      actor: adminActor
    });

    const adminBoot = await server.identity.bootstrapAdmin({ id: "demo-admin", name: "Demo Platform Admin" });
    await server.identity.updateAccount(
      "demo-admin",
      {
        roles: [ROLES.PLATFORM_ADMIN, ROLES.DEVELOPER_OWNER],
        team: "commerce"
      },
      { id: "demo-admin" }
    );
    await server.identity.createAccount({
      id: "demo-reviewer",
      name: "Demo Reviewer",
      kind: "service",
      roles: [ROLES.REVIEWER, ROLES.API_ADMIN],
      team: "commerce",
      status: "active",
      actor: adminActor
    });
    const reviewerToken = await server.identity.issueAuthorToken({
      accountId: "demo-reviewer",
      name: "Demo Reviewer Token",
      actor: adminActor
    });

    // Seed two OBO end-user identities so regional row-level isolation works immediately
    await server.identity.createAccount({
      id: "alice",
      name: "Alice (Sales CN-East)",
      kind: "service",
      roles: [ROLES.DEVELOPER_OWNER],
      team: "sales",
      department: "sales",
      region: "cn-east",
      status: "active",
      actor: adminActor
    });
    const aliceCred = await server.identity.issueAuthorToken({
      accountId: "alice",
      name: "Alice Demo Token",
      actor: adminActor
    });

    await server.identity.createAccount({
      id: "bob",
      name: "Bob (Finance US-West)",
      kind: "service",
      roles: [ROLES.DEVELOPER_OWNER],
      team: "finance",
      department: "finance",
      region: "us-west",
      status: "active",
      actor: adminActor
    });
    const bobCred = await server.identity.issueAuthorToken({
      accountId: "bob",
      name: "Bob Demo Token",
      actor: adminActor
    });

    // 1. Keyset-paginated orders API with Denied margin field + repeatable HTTP/MCP acceptance case
    const ordersDef = {
      api: {
        id: "commerce-orders",
        name: "Commerce Orders (Keyset)",
        description: "Query commerce orders with stable SQL Keyset pagination and hidden internal margin",
        kind: "sql-read",
        toolset: "commerce",
        method: "GET",
        operation: "SELECT",
        path: "/v1/orders",
        dataSource: "demo-commerce",
        pagination: {
          mode: "keyset",
          orderBy: [{ column: "order_id", direction: "ASC" }],
          defaultPageSize: 3,
          maxPageSize: 20
        },
        limits: { timeoutMs: 3000, maxRows: 20 }
      },
      sql: "SELECT order_id, customer_id, department, region, status, amount, internal_margin, created_at FROM orders WHERE status = :status",
      params: [{ name: "status", type: "TEXT", source: "Query", example: "paid", required: true }],
      fields: [
        { name: "order_id", type: "TEXT", permission: "Allowed" },
        { name: "customer_id", type: "TEXT", permission: "Allowed" },
        { name: "department", type: "TEXT", permission: "Allowed" },
        { name: "region", type: "TEXT", permission: "Allowed" },
        { name: "status", type: "TEXT", permission: "Allowed" },
        { name: "amount", type: "NUMERIC", permission: "Allowed" },
        { name: "internal_margin", type: "NUMERIC", permission: "Denied" },
        { name: "created_at", type: "TEXT", permission: "Allowed" }
      ]
    };
    const oCand = await server.publication.propose({ apiId: "commerce-orders", definition: ordersDef, proposedBy: adminActor, actor: adminActor });
    await server.publication.approve({ candidateId: oCand.candidate.id, reviewer: reviewerActor, actor: reviewerActor });
    await server.publication.activate({ candidateId: oCand.candidate.id, actor: adminActor });

    // 2. OBO row-scoped API (auto-injects department & region from verified user token)
    const regionalDef = {
      api: {
        id: "regional-orders",
        name: "Regional Orders (OBO Scope)",
        description: "Enforces department & region row-level isolation from verified OBO user identity",
        kind: "sql-read",
        toolset: "commerce",
        method: "GET",
        operation: "SELECT",
        path: "/v1/regional-orders",
        dataSource: "demo-commerce",
        agentic: {
          oboEnabled: true,
          oboRequired: true,
          rowScope: { departmentColumn: "department", regionColumn: "region" }
        },
        limits: { timeoutMs: 3000, maxRows: 20 }
      },
      sql: "SELECT order_id, customer_id, department, region, status, amount FROM orders",
      params: [],
      fields: [
        { name: "order_id", type: "TEXT", permission: "Allowed" },
        { name: "customer_id", type: "TEXT", permission: "Allowed" },
        { name: "department", type: "TEXT", permission: "Allowed" },
        { name: "region", type: "TEXT", permission: "Allowed" },
        { name: "status", type: "TEXT", permission: "Allowed" },
        { name: "amount", type: "NUMERIC", permission: "Allowed" }
      ]
    };
    const rCand = await server.publication.propose({ apiId: "regional-orders", definition: regionalDef, proposedBy: adminActor, actor: adminActor });
    await server.publication.approve({ candidateId: rCand.candidate.id, reviewer: reviewerActor, actor: reviewerActor });
    await server.publication.activate({ candidateId: rCand.candidate.id, actor: adminActor });

    // 3. Customer profiles (v1 published with masking + v2 pending candidate removing 'tier' -> migration_required!)
    const customerV1 = {
      api: {
        id: "customer-profiles",
        name: "Customer Profiles",
        description: "Customer master view with partial email masking & pending v2 compatibility gate",
        kind: "sql-read",
        toolset: "commerce",
        method: "GET",
        operation: "SELECT",
        path: "/v1/customers",
        dataSource: "demo-commerce",
        limits: { timeoutMs: 3000, maxRows: 20 }
      },
      sql: "SELECT customer_id, full_name, contact_email, customer_tax_id, tier, region FROM customers WHERE region = :region",
      params: [{ name: "region", type: "TEXT", source: "Query", example: "cn-east", required: true }],
      fields: [
        { name: "customer_id", type: "TEXT", permission: "Allowed" },
        { name: "full_name", type: "TEXT", permission: "Allowed" },
        { name: "contact_email", type: "TEXT", permission: "Allowed", mask: "partial" },
        { name: "customer_tax_id", type: "TEXT", permission: "Denied" },
        { name: "tier", type: "TEXT", permission: "Allowed" },
        { name: "region", type: "TEXT", permission: "Allowed" }
      ]
    };
    const cCand1 = await server.publication.propose({ apiId: "customer-profiles", definition: customerV1, proposedBy: adminActor, actor: adminActor });
    await server.publication.approve({ candidateId: cCand1.candidate.id, reviewer: reviewerActor, actor: reviewerActor });
    await server.publication.activate({ candidateId: cCand1.candidate.id, actor: adminActor });

    // 4. Controlled write API (seeded via release so R1 write-SQL candidate gate stays strict)
    const restockDef = {
      api: {
        id: "inventory-restock",
        name: "Inventory Restock Write",
        description: "Controlled SQL write requiring idempotencyKey and formal approval ticket above batchThreshold",
        kind: "sql-write",
        toolset: "commerce",
        method: "POST",
        operation: "UPDATE",
        path: "/v1/inventory/restock",
        dataSource: "demo-commerce",
        limits: { timeoutMs: 3000, maxRows: 20, batchThreshold: 5 }
      },
      sql: "UPDATE inventory SET stock_qty = stock_qty + :delta WHERE sku = :sku RETURNING sku, stock_qty",
      params: [
        { name: "sku", type: "TEXT", source: "Body", example: "SKU-GATEWAY-01", required: true },
        { name: "delta", type: "INTEGER", source: "Body", example: "5", required: true }
      ],
      fields: [
        { name: "sku", type: "TEXT", permission: "Allowed" },
        { name: "stock_qty", type: "INTEGER", permission: "Allowed" }
      ]
    };
    const restockHash = crypto.createHash("sha256").update(JSON.stringify(restockDef)).digest("hex");
    await server.store.apis.upsert({
      id: "inventory-restock",
      name: "Inventory Restock Write",
      ownerTeam: "commerce",
      owner: adminActor.id,
      activeReleaseNo: 1
    });
    await server.store.releases.create({
      apiId: "inventory-restock",
      releaseNo: 1,
      definition: restockDef,
      definitionHash: restockHash,
      environment: "prod"
    });

    // Consumer & bindings (create bindings BEFORE proposing v2 customer-profiles so v2 triggers migration_required!)
    const consumer = await server.identity.createConsumer({
      id: "demo-ai-assistant",
      name: "Demo AI Shopping Assistant",
      kind: "agent",
      team: "commerce",
      actor: adminActor
    });
    const cred = await server.identity.issueConsumerCredential(consumer.id, { name: "demo-key", actor: adminActor });

    const bindingSpecs = [
      ["commerce-orders", ["order_id", "customer_id", "department", "region", "status", "amount", "created_at"]],
      ["regional-orders", ["order_id", "customer_id", "department", "region", "status", "amount"]],
      ["customer-profiles", ["customer_id", "full_name", "contact_email", "tier", "region"]],
      ["inventory-restock", ["sku", "stock_qty"]]
    ];
    for (const [apiId, allowedFields] of bindingSpecs) {
      await server.store.bindings.create({
        consumerId: consumer.id,
        apiId,
        environment: "prod",
        allowedFields,
        rateLimitPerMin: 300,
        approvedBy: adminActor.id
      });
    }

    // Seed repeatable HTTP+MCP acceptance suite on commerce-orders
    if (server.acceptance?.saveCases) {
      await server.acceptance.saveCases({
        apiId: "commerce-orders",
        actor: adminActor,
        cases: [
          {
            id: "orders-paid-ok",
            name: "已支付订单允许查询且隐藏 internal_margin",
            identity: { kind: "consumer", consumerId: consumer.id },
            request: { params: { status: "paid" }, channels: ["http", "mcp"] },
            expect: {
              outcome: "allow",
              requiredFields: ["order_id", "amount", "status"],
              forbiddenFields: ["internal_margin"]
            }
          }
        ]
      });
    }

    // Propose Customer Profiles v2 candidate (drops 'tier' -> pending review with migration_required verdict)
    const customerV2 = {
      ...customerV1,
      sql: "SELECT customer_id, full_name, contact_email, customer_tax_id, region FROM customers WHERE region = :region",
      fields: customerV1.fields.filter((f) => f.name !== "tier")
    };
    await server.publication.propose({ apiId: "customer-profiles", definition: customerV2, proposedBy: adminActor, actor: adminActor });

    const listening = await server.listen(port, host);
    const url = listening.url;

    if (!quiet) {
      process.stdout.write(
        [
          "",
          "========================================================================",
          "  DataAPI Studio — 60-Second Interactive Demo Ready",
          "========================================================================",
          `  Workbench UI        : ${url}`,
          `  Admin Token         : ${adminBoot.rawToken}  (demo-admin: author + platform-admin)`,
          `  Reviewer Token      : ${reviewerToken.rawToken}  (demo-reviewer: approve + write tickets)`,
          `  Consumer Credential : ${cred.rawSecret}  (demo-ai-assistant -> /svc/* & /mcp)`,
          `  OBO User Alice      : ${aliceCred.rawToken}  (sales / cn-east)`,
          `  OBO User Bob        : ${bobCred.rawToken}  (finance / us-west)`,
          "",
          "  Quick Try (Keyset Pagination + Masking):",
          `  curl -H "Authorization: Bearer ${cred.rawSecret}" "${url}/svc/v1/orders?status=paid"`,
          `  curl -H "Authorization: Bearer ${cred.rawSecret}" -H "X-Delegated-User-Token: ${aliceCred.rawToken}" "${url}/svc/v1/regional-orders"`,
          "========================================================================",
          ""
        ].join("\n")
      );
    }

    return {
      server,
      url,
      adminToken: adminBoot.rawToken,
      reviewerToken: reviewerToken.rawToken,
      aliceToken: aliceCred.rawToken,
      bobToken: bobCred.rawToken,
      consumerId: consumer.id,
      consumerSecret: cred.rawSecret,
      async close() {
        await server.close();
        sqliteAdapter.close();
      }
    };
  } catch (err) {
    await server.close().catch(() => {});
    sqliteAdapter.close();
    throw err;
  }
}

module.exports = {
  createDemoSqliteAdapter,
  startDemoServer
};
