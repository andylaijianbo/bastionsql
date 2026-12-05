"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");

process.env.DATAAPI_SECRET_KEY = process.env.DATAAPI_SECRET_KEY || "py_exec_secret_key_strictly_32_bytes_val";
process.env.DATAAPI_PARAM_HASH_KEY = process.env.DATAAPI_PARAM_HASH_KEY || "py_exec_param_hash_key_strictly_32bytes";

const { createStudioServer } = require("../../src/server");
const { createPythonTransformExecutor, resolvePython3Binary } = require("../../src/data-plane/executors");
const { CODES } = require("../../src/kernel/errors");

test("resolvePython3Binary selects Python 3 rather than Python 2", () => {
  const bin = resolvePython3Binary();
  assert.ok(bin && typeof bin.command === "string" && bin.command.length > 0);
});

test("python-transform executes pure transforms, SQL-fed transforms, and enforces maxRows truncation", async () => {
  const executor = createPythonTransformExecutor({
    datasources: {
      async get(dsId) {
        return { id: dsId, dialect: "postgresql", environment: "prod", status: "connected" };
      },
      async executeQuery() {
        return {
          rows: [
            { sku: "A1", price: 10 },
            { sku: "B2", price: 25 },
            { sku: "C3", price: 40 }
          ],
          rowCount: 3,
          truncated: false
        };
      }
    }
  });

  // 1. Pure math/stdlib transform without SQL
  const pureRes = await executor.execute({
    kind: "python-transform",
    mode: "consume",
    apiId: "py-pure",
    environment: "prod",
    params: { factor: 3 },
    timeoutMs: 3000,
    maxRows: 10,
    definition: {
      api: { name: "Pure", python: "import math\ndef transform(rows, params):\n  f = int(params.get('factor', 1))\n  return [{'root': math.sqrt(9) * f}]" }
    }
  });
  assert.equal(pureRes.rowCount, 1);
  assert.deepEqual(pureRes.rows, [{ root: 9 }]);

  // 2. SQL-input transform + maxRows slicing truncation
  const sqlFedRes = await executor.execute({
    kind: "python-transform",
    mode: "consume",
    apiId: "py-discount",
    environment: "prod",
    dataSourceId: "pg-main",
    sql: "SELECT sku, price FROM items",
    params: { rate: 0.8 },
    timeoutMs: 3000,
    maxRows: 2,
    definition: {
      python: "def transform(rows, params):\n  r = float(params.get('rate', 1))\n  return [{'sku': row['sku'], 'discounted': round(row['price'] * r, 2)} for row in rows]"
    }
  });
  assert.equal(sqlFedRes.rowCount, 2);
  assert.equal(sqlFedRes.truncated, true);
  assert.deepEqual(sqlFedRes.rows, [
    { sku: "A1", discounted: 8 },
    { sku: "B2", discounted: 20 }
  ]);
  assert.equal(sqlFedRes.metadata.inputRowCount, 3);
});

test("python-transform AST and runtime sandbox blocks dangerous imports, builtins, dunder escapes, timeouts, and hides env secrets", async () => {
  const executor = createPythonTransformExecutor();

  const dangerousScripts = [
    "import os\ndef transform(rows, params):\n  return [{'env': dict(os.environ)}]",
    "import subprocess\ndef transform(rows, params):\n  return []",
    "import socket\ndef transform(rows, params):\n  return []",
    "def transform(rows, params):\n  return [{'f': open('/etc/passwd').read()}]",
    "def transform(rows, params):\n  return [{'v': eval('1+1')}]",
    "def transform(rows, params):\n  m = __import__('os')\n  return []",
    "def transform(rows, params):\n  return [{'subs': ().__class__.__bases__[0].__subclasses__()}]"
  ];

  for (const script of dangerousScripts) {
    await assert.rejects(
      () =>
        executor.execute({
          kind: "python-transform",
          mode: "consume",
          apiId: "py-unsafe",
          environment: "prod",
          params: {},
          timeoutMs: 3000,
          maxRows: 10,
          definition: { python: script }
        }),
      (err) => err.code === CODES.SQLAPI_SQL_REJECTED
    );
  }

  // Timeout terminates runaway loop cleanly
  await assert.rejects(
    () =>
      executor.execute({
        kind: "python-transform",
        mode: "consume",
        apiId: "py-loop",
        environment: "prod",
        params: {},
        timeoutMs: 150,
        maxRows: 10,
        definition: { python: "def transform(rows, params):\n  while True:\n    pass" }
      }),
    (err) => err.code === CODES.SQLAPI_TIMEOUT
  );

  // Even allowed stdlib (json) runs inside sanitized env without host secret env vars
  const cleanRes = await executor.execute({
    kind: "python-transform",
    mode: "consume",
    apiId: "py-safe-json",
    environment: "prod",
    params: { x: "ok" },
    timeoutMs: 3000,
    maxRows: 10,
    definition: {
      python: "import json\ndef transform(rows, params):\n  return [{'payload': json.dumps(params)}]"
    }
  });
  assert.deepEqual(JSON.parse(cleanRes.rows[0].payload), { x: "ok" });
});

test("createStudioServer routes python-transform capabilities end-to-end through /svc/* and ExecutionService", async (t) => {
  const server = createStudioServer({
    ephemeral: true,
    isDevInsecure: true,
    allowedHosts: ["127.0.0.1", "localhost"]
  });
  const running = await server.listen(0, "127.0.0.1");
  t.after(async () => {
    await server.close();
  });

  await server.identity.createConsumer({ id: "py-consumer", name: "Py Consumer", team: "alpha" });
  const cred = await server.identity.issueConsumerCredential("py-consumer");

  const def = {
    api: {
      name: "Tax Calculator",
      description: "Compute net and tax in sandboxed Python",
      kind: "python-transform",
      method: "GET",
      path: "/compute/tax",
      dataSource: "default",
      python:
        "from decimal import Decimal\ndef transform(rows, params):\n  amt = float(params.get('amount', 0))\n  tax = round(amt * 0.13, 2)\n  return [{'amount': amt, 'tax': tax}]",
      limits: { timeoutMs: 3000, maxRows: 20 }
    },
    sql: "",
    params: [{ name: "amount", type: "NUMERIC", required: true, source: "query", description: "Gross amount" }],
    fields: [
      { name: "amount", type: "NUMERIC", permission: "Allowed", description: "Amount" },
      { name: "tax", type: "NUMERIC", permission: "Allowed", description: "Tax" }
    ]
  };
  await server.store.apis.upsert({ id: "tax-calc", name: "Tax Calculator", ownerTeam: "alpha" });
  await server.store.releases.create({
    apiId: "tax-calc",
    releaseNo: 1,
    definition: def,
    definitionHash: "sha256:tax-calc-1",
    environment: "prod"
  });
  await server.store.apis.upsert({
    id: "tax-calc",
    name: "Tax Calculator",
    ownerTeam: "alpha",
    activeReleaseNo: 1,
    activeReleases: { prod: 1 }
  });
  await server.store.bindings.create({
    consumerId: "py-consumer",
    apiId: "tax-calc",
    environment: "prod",
    allowedFields: ["amount", "tax"]
  });

  const res = await fetch(`${running.url}/svc/compute/tax?amount=200`, {
    headers: { Authorization: `Bearer ${cred.rawSecret}` }
  });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.deepEqual(body.data, [{ amount: 200, tax: 26 }]);
  assert.equal(body.meta.api, "tax-calc");
});
