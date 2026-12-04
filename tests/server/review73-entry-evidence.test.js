const { test, describe } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const yaml = require("yaml");
const { spawnSync } = require("node:child_process");
const { makeWorkspace } = require("../helpers/workspace");
const { createKernel } = require("../../src/kernel");
const { createStudioServer } = require("../../src/server");
const { createMemoryStore } = require("../../src/server/store");

process.env.NODE_ENV = process.env.NODE_ENV || "test";
process.env.DATAAPI_SECRET_KEY = process.env.DATAAPI_SECRET_KEY || "test_secret_key_strictly_32_bytes_value";
process.env.DATAAPI_PARAM_HASH_KEY = process.env.DATAAPI_PARAM_HASH_KEY || "test_param_hash_key_strictly_32_bytes";

const alice = { id: "alice", source: "cli" };
const bin = path.join(__dirname, "../../src/cli/bin.js");

function runCli(workspace, args) {
  return spawnSync(process.execPath, [bin, ...args], {
    cwd: workspace,
    env: { ...process.env, DATAAPI_ACTOR: "alice" },
    encoding: "utf8"
  });
}

function makeBadDefinitionApi() {
  const workspace = makeWorkspace();
  const kernel = createKernel(workspace);
  const created = kernel.createApi({ name: "订单查询", path: "/orders", id: "orders" }, alice);
  const paramsFile = path.join(workspace, "apis", created.id, "params.yaml");
  fs.writeFileSync(paramsFile, yaml.stringify([{ name: "bad", type: "BOGUS", source: "query" }], { lineWidth: 0 }));
  return { workspace, kernel, id: created.id };
}

describe("review-73 real entry evidence", () => {
  test("kernel validate rejects an invalid param definition", () => {
    const { kernel, id } = makeBadDefinitionApi();
    const result = kernel.validate(id, alice);
    assert.equal(result.status, "Failed");
    assert.ok(
      result.messages.some((message) => message.includes("参数定义无效")),
      JSON.stringify(result.messages)
    );
  });

  test("CLI api validate exits non-zero with the same definition error", () => {
    const { workspace, id } = makeBadDefinitionApi();
    const result = runCli(workspace, ["api", "validate", id, "--json"]);
    assert.notEqual(result.status, 0, result.stdout + result.stderr);
    assert.ok(
      result.stdout.includes("参数定义无效") || result.stderr.includes("参数定义无效"),
      `expected the shared definition error, got: ${result.stdout} ${result.stderr}`
    );
  });

  test("DATE values are rejected before any SQL runs (execute entry)", async () => {
    let sqlCalls = 0;
    const adapter = {
      testConnection: async () => ({ ok: true }),
      executeQuery: async () => {
        sqlCalls += 1;
        return { rows: [{ x: 1 }], rowCount: 1, truncated: false, driverSql: "SELECT" };
      }
    };
    const srv = createStudioServer({
      ephemeral: true,
      allowedHosts: ["127.0.0.1", "localhost"],
      datasourceAdapters: { postgresql: adapter }
    });
    try {
      await srv.store.datasources.create({ id: "ds73", name: "ds", dialect: "postgresql", status: "connected" });
      const proposed = await srv.publication.propose({
        apiId: "api73",
        definition: {
          api: {
            id: "api73",
            name: "date api",
            description: "d",
            path: "/date73",
            method: "GET",
            dataSource: "ds73",
            limits: { maxRows: 10, timeoutMs: 1000 }
          },
          sql: "SELECT :d AS x",
          params: [{ name: "d", type: "DATE" }],
          fields: [{ name: "x", type: "TEXT", permission: "Allowed" }]
        },
        proposedBy: { id: "root", roles: ["platform-admin"] }
      });
      await srv.publication.activate({ candidateId: proposed.candidate.id, actor: { id: "root", roles: ["platform-admin"] } });
      const consumer = await srv.identity.createConsumer({ id: "c73", name: "c" });
      const cred = await srv.identity.issueConsumerCredential(consumer.id);
      await srv.store.bindings.create({ consumerId: "c73", apiId: "api73", environment: "prod", allowedFields: ["x"] });

      await assert.rejects(
        () => srv.execution.execute({ credentialToken: cred.rawSecret, apiId: "api73", params: { d: "2026-13-42" } }),
        (err) => err.code === "SQLAPI_PARAM_INVALID"
      );
      assert.equal(sqlCalls, 0, "invalid DATE must be rejected before the adapter runs SQL");
    } finally {
      await srv.close();
    }
  });

  test("DATE values are rejected over real HTTP before any SQL runs", async () => {
    let sqlCalls = 0;
    const adapter = {
      testConnection: async () => ({ ok: true }),
      executeQuery: async () => {
        sqlCalls += 1;
        return { rows: [{ x: 1 }], rowCount: 1, truncated: false, driverSql: "SELECT" };
      }
    };
    const srv = createStudioServer({
      ephemeral: true,
      allowedHosts: ["127.0.0.1", "localhost"],
      datasourceAdapters: { postgresql: adapter }
    });
    const { url } = await srv.listen(0, "127.0.0.1");
    try {
      await srv.store.datasources.create({ id: "ds73h", name: "ds", dialect: "postgresql", status: "connected" });
      const proposed = await srv.publication.propose({
        apiId: "api73h",
        definition: {
          api: {
            id: "api73h",
            name: "date http api",
            description: "d",
            path: "/date73h",
            method: "GET",
            dataSource: "ds73h",
            limits: { maxRows: 10, timeoutMs: 1000 }
          },
          sql: "SELECT :d AS x",
          params: [{ name: "d", type: "DATE" }],
          fields: [{ name: "x", type: "TEXT", permission: "Allowed" }]
        },
        proposedBy: { id: "root", roles: ["platform-admin"] }
      });
      await srv.publication.activate({ candidateId: proposed.candidate.id, actor: { id: "root", roles: ["platform-admin"] } });
      const consumer = await srv.identity.createConsumer({ id: "c73h", name: "c" });
      const cred = await srv.identity.issueConsumerCredential(consumer.id);
      await srv.store.bindings.create({ consumerId: "c73h", apiId: "api73h", environment: "prod", allowedFields: ["x"] });

      const res = await fetch(url + "/svc/date73h?d=2026-13-42", { headers: { Authorization: "Bearer " + cred.rawSecret } });
      assert.equal(res.status, 400, await res.text());
      assert.equal(sqlCalls, 0, "invalid DATE must be rejected before the adapter runs SQL");
    } finally {
      await srv.close();
    }
  });
});
