const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const { createSqliteStore } = require("../../src/server/store/sqlite");

test("P0-6: SQLite store persists data across restarts and encrypts datasource credentials", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "dataapi-sqlite-test-"));
  const dbPath = path.join(tmpDir, "test.sqlite");
  process.env.DATAAPI_SECRET_KEY = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";

  const secretPassword = "SuperSecretPassword123!";

  // 1. First run: initialize and populate store
  {
    const store = createSqliteStore(dbPath);

    // Datasource with secret password
    await store.datasources.create({
      id: "ds-prod",
      name: "Production PG",
      dialect: "postgresql",
      connection: { host: "127.0.0.1", port: 5432, user: "dbadmin", password: secretPassword }
    });

    // API & Release
    await store.apis.upsert({ id: "api-customers", name: "客户服务", activeReleaseNo: 1 });
    await store.releases.create({
      apiId: "api-customers",
      releaseNo: 1,
      candidateId: "cand-1",
      definitionHash: "sha256:abc12345",
      activatedBy: "alice",
      definition: {
        api: { name: "客户服务", path: "/customers", method: "GET" },
        sql: "SELECT id, name, balance FROM customers WHERE id = :id",
        fields: [{ name: "id" }, { name: "name" }, { name: "balance" }]
      }
    });

    // Consumer, Credential, Binding
    await store.consumers.create({ id: "crm-app", name: "CRM System" });
    await store.credentials.create({
      id: "cred-1",
      consumerId: "crm-app",
      tokenHash: "hash-token-123",
      tokenPrefix: "dap_crm_"
    });
    await store.bindings.create({
      id: "bind-1",
      consumerId: "crm-app",
      apiId: "api-customers",
      environment: "prod",
      allowedFields: ["id", "name"]
    });

    // Invocation record
    await store.invocations.create({
      id: "inv-001",
      traceId: "tr-001",
      consumerId: "crm-app",
      bindingId: "bind-1",
      apiId: "api-customers",
      releaseNo: 1,
      paramHash: "sha256:paramhash",
      outcome: "OK",
      rowCount: 1
    });

    // Verify releases are append-only (cannot create duplicate release)
    await assert.rejects(
      () =>
        store.releases.create({
          apiId: "api-customers",
          releaseNo: 1,
          candidateId: "cand-2",
          definitionHash: "sha256:tampered"
        }),
      /releases are append-only/
    );

    store.close();
  }

  // 2. Verify raw SQLite file contents do NOT contain the plaintext password
  const rawDbBytes = fs.readFileSync(dbPath);
  const rawDbString = rawDbBytes.toString("utf8");
  assert.ok(
    !rawDbString.includes(secretPassword),
    "Plaintext password must not exist anywhere in SQLite database file"
  );

  // 3. Second run: re-open database from same file path (simulating restart)
  {
    const store = createSqliteStore(dbPath);

    // Verify datasource credentials decrypted properly
    const ds = await store.datasources.get("ds-prod");
    assert.ok(ds);
    assert.equal(ds.name, "Production PG");
    assert.equal(ds.connection.password, secretPassword);

    // Verify API and active release
    const api = await store.apis.get("api-customers");
    assert.ok(api);
    assert.equal(api.activeReleaseNo, 1);

    const rel = await store.releases.getActive("api-customers");
    assert.ok(rel);
    assert.equal(rel.definitionHash, "sha256:abc12345");
    assert.equal(rel.definition.sql, "SELECT id, name, balance FROM customers WHERE id = :id");

    // Verify consumer and binding
    const consumer = await store.consumers.get("crm-app");
    assert.ok(consumer);
    assert.equal(consumer.name, "CRM System");

    const bindings = await store.bindings.list({ consumerId: "crm-app" });
    assert.equal(bindings.length, 1);
    assert.deepEqual(bindings[0].allowedFields, ["id", "name"]);

    // Verify invocation history
    const invs = await store.invocations.list({ apiId: "api-customers" });
    assert.equal(invs.length, 1);
    assert.equal(invs[0].id, "inv-001");
    assert.equal(invs[0].outcome, "OK");

    store.close();
  }

  // Cleanup
  fs.rmSync(tmpDir, { recursive: true, force: true });
});
