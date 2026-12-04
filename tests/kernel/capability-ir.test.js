const { test } = require("node:test");
const assert = require("node:assert/strict");

const { compileCapabilityIR, projectEffectiveFields, projectMcpTool } = require("../../src/core/contract");
const { buildToolDefinition } = require("../../src/server/mcp");

function sampleRelease() {
  return {
    apiId: "customer-order-balances",
    releaseNo: 3,
    environment: "prod",
    definitionHash: "sha256:abc123",
    definition: {
      api: {
        name: "Customer Order Balances",
        description: "Fetch order balances for a customer",
        operation: "SELECT",
        method: "get",
        path: "/customers/:cust_id/balances",
        dataSource: "pg-main",
        schema: "ledger",
        freshness: "5m",
        limits: { timeoutMs: 2500, maxRows: 250 }
      },
      sql: "SELECT order_id, total_amount, secret_note, card_last4 FROM orders WHERE customer_id = :cust_id",
      params: [
        {
          name: "cust_id",
          type: "string",
          source: "path",
          description: "Customer unique identifier",
          maxLength: 64,
          pattern: "^c-[0-9]+$"
        },
        {
          name: "min_amount",
          type: "NUMERIC",
          required: false,
          min: 0,
          max: 100000,
          description: "Minimum order total"
        },
        {
          name: "status",
          type: "STRING",
          required: true,
          enum: ["OPEN", "CLOSED"],
          description: "Order status filter"
        }
      ],
      fields: [
        { name: "order_id", type: "UUID", permission: "Allowed", description: "Order ID" },
        { name: "total_amount", type: "NUMERIC", permission: "Allowed", description: "Total amount in cents" },
        { name: "card_last4", type: "STRING", permission: "Masked", sensitive: true, description: "Masked card digits" },
        { name: "secret_note", type: "TEXT", permission: "Denied", description: "Internal secret note" }
      ]
    }
  };
}

test("compileCapabilityIR normalizes naming, route, params, field exposure, limits, freshness, and sql-read backend", () => {
  const ir = compileCapabilityIR("customer-order-balances", sampleRelease());

  assert.equal(ir.apiId, "customer-order-balances");
  assert.equal(ir.toolName, "customer_order_balances");
  assert.equal(ir.name, "Customer Order Balances");
  assert.equal(ir.description, "Fetch order balances for a customer");
  assert.equal(ir.kind, "sql-read");
  assert.equal(ir.sideEffect, "read");
  assert.equal(ir.environment, "prod");
  assert.equal(ir.releaseNo, 3);
  assert.equal(ir.definitionHash, "sha256:abc123");

  assert.deepEqual(ir.route, {
    method: "GET",
    path: "/customers/{cust_id}/balances"
  });

  assert.equal(ir.freshness, "5m");
  assert.deepEqual(ir.limits, { timeoutMs: 2500, maxRows: 250 });
  assert.deepEqual(ir.backend, {
    kind: "sql-read",
    dataSource: "pg-main",
    operation: "SELECT",
    sql: "SELECT order_id, total_amount, secret_note, card_last4 FROM orders WHERE customer_id = :cust_id",
    schema: "ledger"
  });

  assert.equal(ir.params.length, 3);
  assert.deepEqual(ir.params[0], {
    name: "cust_id",
    type: "STRING",
    required: true,
    source: "path",
    description: "Customer unique identifier",
    maxLength: 64,
    pattern: "^c-[0-9]+$"
  });
  assert.deepEqual(ir.params[1], {
    name: "min_amount",
    type: "NUMERIC",
    required: false,
    source: "query",
    description: "Minimum order total",
    min: 0,
    max: 100000
  });
  assert.deepEqual(ir.params[2], {
    name: "status",
    type: "STRING",
    required: true,
    source: "query",
    description: "Order status filter",
    enum: ["OPEN", "CLOSED"]
  });

  assert.deepEqual(
    ir.fields.map((f) => ({ name: f.name, exposure: f.exposure })),
    [
      { name: "order_id", exposure: "allow" },
      { name: "total_amount", exposure: "allow" },
      { name: "card_last4", exposure: "mask" },
      { name: "secret_note", exposure: "deny" }
    ]
  );
});

test("compileCapabilityIR infers sql-write sideEffect and clamps server limits when options are supplied", () => {
  const ir = compileCapabilityIR(
    "write-order",
    {
      environment: "test",
      definition: {
        api: {
          name: "Write Order",
          operation: "UPDATE",
          method: "POST",
          path: "/orders/update",
          limits: { timeoutMs: 9000, maxRows: 5000 }
        },
        sql: "UPDATE orders SET status = :status WHERE id = :id",
        params: [{ name: "id", type: "INTEGER", required: true }],
        fields: [{ name: "updated", type: "INTEGER", permission: "Allowed" }]
      }
    },
    {
      limits: { maxTimeoutMs: 5000, maxMaxRows: 1000 }
    }
  );

  assert.equal(ir.toolName, "write_order");
  assert.equal(ir.kind, "sql-write");
  assert.equal(ir.sideEffect, "write");
  assert.equal(ir.environment, "test");
  assert.deepEqual(ir.limits, { timeoutMs: 5000, maxRows: 1000 });
  assert.equal(ir.params[0].source, "body");
});

test("projectEffectiveFields intersects non-denied IR fields with binding allowedFields", () => {
  const ir = compileCapabilityIR("customer-order-balances", sampleRelease());

  // Even if binding mentions secret_note, release-level Denied keeps it excluded.
  const projection = projectEffectiveFields(ir, ["order_id", "card_last4", "secret_note"]);
  assert.deepEqual(projection.permittedNames, ["order_id", "card_last4"]);
  assert.deepEqual(projection.omittedNames, ["total_amount", "secret_note"]);
  assert.equal(projection.permitted.length, 2);

  // Empty allowlist grants no fields (never a wildcard).
  const emptyProjection = projectEffectiveFields(ir, []);
  assert.deepEqual(emptyProjection.permittedNames, []);
  assert.deepEqual(emptyProjection.omittedNames, ["order_id", "total_amount", "card_last4", "secret_note"]);
});

test("projectMcpTool builds constrained inputSchema and typed outputSchema, matching buildToolDefinition", () => {
  const release = sampleRelease();
  const ir = compileCapabilityIR("customer-order-balances", release);
  const bindingAllowed = ["order_id", "total_amount", "card_last4", "secret_note"];

  const tool = projectMcpTool(ir, bindingAllowed);
  assert.equal(tool.name, "customer_order_balances");
  assert.equal(
    tool.description,
    "Fetch order balances for a customer Data freshness: 5m. Max rows: 250."
  );

  // inputSchema constraints preserved + fields enum narrowed to permitted fields
  assert.deepEqual(tool.inputSchema.required, ["cust_id", "status"]);
  assert.deepEqual(tool.inputSchema.properties.cust_id, {
    type: "string",
    description: "Customer unique identifier",
    maxLength: 64,
    pattern: "^c-[0-9]+$"
  });
  assert.deepEqual(tool.inputSchema.properties.min_amount, {
    type: "number",
    description: "Minimum order total",
    minimum: 0,
    maximum: 100000
  });
  assert.deepEqual(tool.inputSchema.properties.status, {
    type: "string",
    description: "Order status filter",
    enum: ["OPEN", "CLOSED"]
  });
  assert.deepEqual(tool.inputSchema.properties.fields.items.enum, [
    "order_id",
    "total_amount",
    "card_last4"
  ]);

  // Typed outputSchema has data array items with typed properties + descriptions, and meta
  assert.equal(tool.outputSchema.type, "object");
  assert.deepEqual(tool.outputSchema.required, ["data", "meta"]);
  assert.equal(tool.outputSchema.properties.data.type, "array");
  assert.equal(tool.outputSchema.properties.data.items.type, "object");
  assert.deepEqual(tool.outputSchema.properties.data.items.properties, {
    order_id: { type: ["string", "null"], format: "uuid", description: "Order ID" },
    total_amount: { type: ["number", "string", "null"], description: "Total amount in cents" },
    card_last4: { type: ["string", "null"], description: "Masked card digits (masked)" }
  });
  assert.equal("secret_note" in tool.outputSchema.properties.data.items.properties, false);

  // Also verify integer, boolean, json, date, and masked numeric field schemas
  const richIr = compileCapabilityIR("rich-types", {
    definition: {
      api: { name: "Rich Types", method: "GET", path: "/rich" },
      fields: [
        { name: "count", type: "BIGINT", permission: "Allowed" },
        { name: "active", type: "BOOLEAN", permission: "Allowed" },
        { name: "payload", type: "JSONB", permission: "Allowed" },
        { name: "created_on", type: "DATE", permission: "Allowed" },
        { name: "masked_salary", type: "NUMERIC", permission: "Masked" }
      ]
    }
  });
  const richTool = projectMcpTool(richIr, ["count", "active", "payload", "created_on", "masked_salary"]);
  assert.deepEqual(richTool.outputSchema.properties.data.items.properties, {
    count: { type: ["integer", "string", "null"], description: "count" },
    active: { type: ["boolean", "null"], description: "active" },
    payload: { type: ["object", "array", "null"], description: "payload" },
    created_on: { type: ["string", "null"], description: "created_on" },
    masked_salary: { type: ["string", "null"], description: "masked_salary (masked)" }
  });

  assert.equal(tool.outputSchema.properties.meta.type, "object");
  assert.deepEqual(tool.outputSchema.properties.meta.required, [
    "api",
    "release",
    "rowCount",
    "truncated",
    "omittedFields",
    "freshness",
    "traceId"
  ]);

  // Delegated buildToolDefinition produces the identical definition
  const delegated = buildToolDefinition("customer-order-balances", release, { allowedFields: bindingAllowed });
  assert.deepEqual(delegated, tool);
});
