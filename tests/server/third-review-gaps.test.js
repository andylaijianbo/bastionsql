const { test, describe, before, after } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const { createStudioServer } = require("../../src/server");
const { loadServerConfig } = require("../../src/server/config");
const { createSqliteStore } = require("../../src/server/store/sqlite");
const { createMemoryStore } = require("../../src/server/store");
const { createMockPgAdapter } = require("../helpers/mock-datasource");
const { CODES, KernelError } = require("../../src/kernel/errors");
const { ROLES } = require("../../src/kernel/roles");

process.env.NODE_ENV = "test";
process.env.DATAAPI_PARAM_HASH_KEY = "test_param_hash_key_strictly_32_bytes";
process.env.DATAAPI_SECRET_KEY = "test_secret_key_strictly_32_bytes_value";

async function jsonFetch(url, options = {}) {
  const headers = { ...(options.headers || {}) };
  let body = options.body;
  if (body && typeof body === "object" && !(body instanceof Buffer)) {
    headers["Content-Type"] = "application/json";
    body = JSON.stringify(body);
  }
  const res = await fetch(url, { ...options, headers, body });
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {}
  return { status: res.status, headers: res.headers, body: json, text };
}

describe("Section 6: 16 Third-Review Regression Tests", () => {
  let tmpDir;
  let serverInstance;
  let serverUrl;
  let adminToken;
  let devToken;
  let mockPg;

  before(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "dataapi-third-review-"));
    mockPg = createMockPgAdapter();
    mockPg.seedMockTable("default", "orders", [
      { id: 1, customer: "Alice", total: 100 },
      { id: 2, customer: "Bob", total: 200 }
    ]);

    serverInstance = createStudioServer({
      ephemeral: true,
      allowedHosts: ["127.0.0.1", "localhost"],
      datasourceAdapters: { postgresql: mockPg }
    });

    const listenRes = await serverInstance.listen(0, "127.0.0.1");
    serverUrl = listenRes.url;

    // Bootstrap initial admin
    const boot = await serverInstance.identity.bootstrapAdmin({ id: "admin-root", name: "Platform Admin" });
    adminToken = boot.rawToken;

    // Create a developer account
    await serverInstance.identity.createAccount({
      id: "dev-user",
      name: "Developer Alice",
      roles: [ROLES.DEVELOPER_OWNER],
      team: "team-a",
      status: "active"
    });
    const devTokRes = await serverInstance.identity.issueAuthorToken({
      accountId: "dev-user",
      name: "Alice Token"
    });
    devToken = devTokRes.rawToken;
  });

  after(async () => {
    if (serverInstance && serverInstance.close) {
      await serverInstance.close();
    }
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {}
  });

  // 1. developer 吊销他人 / admin 的 token -> 403
  test("1: Developer revoking admin or other user token returns 403", async () => {
    const adminTokens = await serverInstance.store.authorTokens.list({ accountId: "admin-root" });
    assert.ok(adminTokens.length > 0);
    const targetTokenId = adminTokens[0].id;

    // Developer attempts to revoke admin token
    const res = await jsonFetch(`${serverUrl}/manage/tokens/${targetTokenId}/revoke`, {
      method: "POST",
      headers: { Authorization: `Bearer ${devToken}` }
    });
    assert.equal(res.status, 403, "Developer must be rejected with 403 when revoking another user token");
    assert.equal(res.body.code, CODES.SQLAPI_FORBIDDEN);

    // Developer can revoke their own token
    const myTokens = await serverInstance.store.authorTokens.list({ accountId: "dev-user" });
    const myTokenId = myTokens[0].id;
    const ownRes = await jsonFetch(`${serverUrl}/manage/tokens/${myTokenId}/revoke`, {
      method: "POST",
      headers: { Authorization: `Bearer ${devToken}` }
    });
    assert.equal(ownRes.status, 200, "Developer can revoke their own token");
    assert.equal(ownRes.body.revoked, true);
  });

  // 2. 降权后旧 token 立即失去高权限；停用账号后所有 token 401
  test("2: Role demotion takes effect immediately; disabled account returns 401", async () => {
    // Create an api-admin account
    await serverInstance.identity.createAccount({
      id: "temp-admin",
      name: "Temp Admin",
      roles: [ROLES.API_ADMIN],
      team: "ops",
      status: "active"
    });
    const tokRes = await serverInstance.identity.issueAuthorToken({ accountId: "temp-admin" });
    const tempAdminToken = tokRes.rawToken;

    // Verify tempAdmin has access to /manage/consumers (requires api-admin)
    const access1 = await jsonFetch(`${serverUrl}/manage/consumers`, {
      headers: { Authorization: `Bearer ${tempAdminToken}` }
    });
    assert.equal(access1.status, 200);

    // Demote temp-admin to reviewer
    const demoteRes = await jsonFetch(`${serverUrl}/manage/accounts/temp-admin`, {
      method: "PATCH",
      headers: { Authorization: `Bearer ${adminToken}` },
      body: { roles: [ROLES.REVIEWER] }
    });
    assert.equal(demoteRes.status, 200);

    // Old token immediately loses api-admin privilege
    const access2 = await jsonFetch(`${serverUrl}/manage/consumers`, {
      headers: { Authorization: `Bearer ${tempAdminToken}` }
    });
    assert.equal(access2.status, 403, "Demoted token must immediately lose high privileges");

    // Disable temp-admin
    const disableRes = await jsonFetch(`${serverUrl}/manage/accounts/temp-admin`, {
      method: "PATCH",
      headers: { Authorization: `Bearer ${adminToken}` },
      body: { status: "disabled" }
    });
    assert.equal(disableRes.status, 200);

    // Disabled account returns 401 on any manage call
    const access3 = await jsonFetch(`${serverUrl}/manage/whoami`, {
      headers: { Authorization: `Bearer ${tempAdminToken}` }
    });
    assert.equal(access3.status, 401, "Token for disabled account must return 401");
  });

  // 3. 账号 al 看不到 owner=alice 的 API / candidates / invocations
  test("3: User 'al' cannot see APIs, candidates, or invocations of user 'alice'", async () => {
    // Create alice and al
    await serverInstance.identity.createAccount({
      id: "alice",
      name: "Alice",
      roles: [ROLES.DEVELOPER_OWNER],
      team: "team-alice",
      status: "active"
    });
    await serverInstance.identity.createAccount({
      id: "al",
      name: "Al",
      roles: [ROLES.DEVELOPER_OWNER],
      team: "team-al",
      status: "active"
    });

    const aliceTok = (await serverInstance.identity.issueAuthorToken({ accountId: "alice" })).rawToken;
    const alTok = (await serverInstance.identity.issueAuthorToken({ accountId: "al" })).rawToken;

    // Alice creates an API
    await jsonFetch(`${serverUrl}/manage/apis/alice-orders/candidates`, {
      method: "POST",
      headers: { Authorization: `Bearer ${aliceTok}` },
      body: {
        definition: {
          api: {
            id: "alice-orders",
            name: "Alice Orders",
            description: "Alice's order API",
            path: "/orders",
            method: "GET",
            operation: "SELECT",
            dataSource: "default",
            limits: { maxRows: 10, timeoutMs: 1000 }
          },
          sql: "SELECT 1;",
          params: [],
          fields: [{ name: "val", type: "INTEGER", permission: "Allowed" }]
        }
      }
    });

    // Al lists APIs -> alice-orders is not visible
    const apisRes = await jsonFetch(`${serverUrl}/manage/apis`, {
      headers: { Authorization: `Bearer ${alTok}` }
    });
    assert.equal(apisRes.status, 200);
    const visibleIds = apisRes.body.map((a) => a.id);
    assert.equal(visibleIds.includes("alice-orders"), false, "Al should not see alice's API");

    // Al directly gets alice-orders -> 403
    const directRes = await jsonFetch(`${serverUrl}/manage/apis/alice-orders`, {
      headers: { Authorization: `Bearer ${alTok}` }
    });
    assert.equal(directRes.status, 403);

    // Al lists candidates -> alice candidates not visible
    const candRes = await jsonFetch(`${serverUrl}/manage/candidates`, {
      headers: { Authorization: `Bearer ${alTok}` }
    });
    assert.equal(candRes.status, 200);
    const candApis = candRes.body.map((c) => c.apiId);
    assert.equal(candApis.includes("alice-orders"), false);

    // Al requests invocations of alice-orders -> 403
    const invRes = await jsonFetch(`${serverUrl}/manage/invocations?apiId=alice-orders`, {
      headers: { Authorization: `Bearer ${alTok}` }
    });
    assert.equal(invRes.status, 403);
  });

  // 4. 非法 API id 被拒绝；创建 API 有审计
  test("4: Invalid API ID rejected with 400; creating API records audit event", async () => {
    // Invalid ID containing uppercase or path traversal
    const res1 = await jsonFetch(`${serverUrl}/manage/apis/BAD_ID/candidates`, {
      method: "POST",
      headers: { Authorization: `Bearer ${adminToken}` },
      body: { definition: { sql: "SELECT 1;" } }
    });
    assert.equal(res1.status, 400);
    assert.equal(res1.body.code, CODES.SQLAPI_VALIDATION_FAILED);

    const res2 = await jsonFetch(`${serverUrl}/manage/apis/${encodeURIComponent("../escape")}/candidates`, {
      method: "POST",
      headers: { Authorization: `Bearer ${adminToken}` },
      body: { definition: { sql: "SELECT 1;" } }
    });
    assert.equal(res2.status, 400);
    assert.equal(res2.body.code, CODES.SQLAPI_VALIDATION_FAILED);

    // Valid propose creates audit
    const validId = "valid-api-audited";
    const res3 = await jsonFetch(`${serverUrl}/manage/apis/${validId}/candidates`, {
      method: "POST",
      headers: { Authorization: `Bearer ${adminToken}` },
      body: {
        definition: {
          api: {
            id: validId,
            name: "Valid API",
            description: "Audited test API",
            path: `/${validId}`,
            method: "GET",
            operation: "SELECT",
            dataSource: "default",
            limits: { maxRows: 100, timeoutMs: 3000 }
          },
          sql: "SELECT 1;",
          params: [],
          fields: [{ name: "c", type: "INTEGER", permission: "Allowed" }]
        }
      }
    });
    assert.equal(res3.status, 200);

    // Check audit events for api.create
    const audits = await serverInstance.store.auditEvents.list({ action: "api.create", targetId: validId });
    assert.ok(audits.length > 0, "api.create audit event must be recorded");
    assert.equal(audits[0].actorId, "admin-root");
  });

  // 5. 数据源 PATCH {name} 后连接信息仍在；`PATCH {status/dialect/id}` 不生效
  test("5: Datasource PATCH {name} preserves connection secrets; PATCH status/dialect/id ignored", async () => {
    const dsRes = await jsonFetch(`${serverUrl}/manage/datasources`, {
      method: "POST",
      headers: { Authorization: `Bearer ${adminToken}` },
      body: {
        id: "patch-ds-test",
        name: "Initial Name",
        dialect: "postgresql",
        connection: {
          host: "127.0.0.1",
          port: 5432,
          database: "mydb",
          user: "myuser",
          password: "supersecretpassword"
        }
      }
    });
    assert.equal(dsRes.status, 201);

    // PATCH with name and attempted modification of immutable fields
    const patchRes = await jsonFetch(`${serverUrl}/manage/datasources/patch-ds-test`, {
      method: "PATCH",
      headers: { Authorization: `Bearer ${adminToken}` },
      body: {
        name: "Updated Name",
        dialect: "sqlite",
        id: "hacked-id",
        status: "offline"
      }
    });
    assert.equal(patchRes.status, 200);
    assert.equal(patchRes.body.name, "Updated Name");
    assert.equal(patchRes.body.dialect, "postgresql", "Dialect must remain unchanged");
    assert.equal(patchRes.body.id, "patch-ds-test", "ID must remain unchanged");

    // Fetch from store and verify connection password is still present and decrypted
    const loadedDs = await serverInstance.store.datasources.get("patch-ds-test");
    assert.equal(loadedDs.name, "Updated Name");
    assert.equal(loadedDs.connection.password, "supersecretpassword", "Connection password must NOT be lost on PATCH");
  });

  // 6. connectionString 带 ?host= / ?options=、connection.options -> 拒绝；白名单为空（非 dev）-> 拒绝注册
  test("6: Datasource rejects query parameters (?host= / ?options=) and options injection; empty allowedHosts rejected in prod", async () => {
    // ?host= injection
    const res1 = await jsonFetch(`${serverUrl}/manage/datasources`, {
      method: "POST",
      headers: { Authorization: `Bearer ${adminToken}` },
      body: {
        id: "ds-ssrf-1",
        dialect: "postgresql",
        connection: "postgresql://user:pass@127.0.0.1:5432/db?host=169.254.169.254"
      }
    });
    assert.equal(res1.status, 400);
    assert.equal(res1.body.code, CODES.SQLAPI_VALIDATION_FAILED);

    // ?options= injection
    const res2 = await jsonFetch(`${serverUrl}/manage/datasources`, {
      method: "POST",
      headers: { Authorization: `Bearer ${adminToken}` },
      body: {
        id: "ds-options-query",
        dialect: "postgresql",
        connection: "postgresql://user:pass@127.0.0.1:5432/db?options=-c%20search_path=bad"
      }
    });
    assert.equal(res2.status, 400);

    // connection.options object injection
    const res3 = await jsonFetch(`${serverUrl}/manage/datasources`, {
      method: "POST",
      headers: { Authorization: `Bearer ${adminToken}` },
      body: {
        id: "ds-options-obj",
        dialect: "postgresql",
        connection: {
          host: "127.0.0.1",
          port: 5432,
          database: "db",
          options: "-c search_path=bad"
        }
      }
    });
    assert.equal(res3.status, 400);

    // Empty whitelist in non-dev environment throws on registration
    const { createDataSourceRegistry } = require("../../src/server/datasource");
    const memStore = createMemoryStore();
    const registry = createDataSourceRegistry(memStore, { allowedHosts: [], isDevInsecure: false });
    await assert.rejects(
      () => registry.register({ id: "ds-empty-whitelist", dialect: "postgresql", connection: { host: "127.0.0.1" } }),
      (err) => err.code === CODES.SQLAPI_VALIDATION_FAILED
    );
  });

  // 7. 数据源测试连接错误不含驱动原文
  test("7: Datasource testConnection error does not leak driver internal details", async () => {
    const { createDataSourceRegistry } = require("../../src/server/datasource");
    const memStore = createMemoryStore();
    const registry = createDataSourceRegistry(memStore, { allowedHosts: ["127.0.0.1"], isDevInsecure: false });
    const res = await registry.testConnection({
      host: "127.0.0.1",
      port: 54399,
      database: "unreachable_db",
      user: "u",
      password: "p"
    });

    assert.equal(res.ok, false);
    assert.ok(["unreachable", "auth_failed", "timeout"].includes(res.error));
    assert.equal(res.details, undefined, "Driver stack/details must not be returned");
  });

  // 8. 配置 maxMaxRows 后，propose 超限被拒；执行结果被服务端截断
  test("8: maxMaxRows limits propose definition and truncates runtime execution", async () => {
    const limitedServer = createStudioServer({
      ephemeral: true,
      limits: { maxMaxRows: 50, defaultMaxRows: 50 },
      allowedHosts: ["127.0.0.1", "localhost"],
      datasourceAdapters: { postgresql: mockPg }
    });
    const { url: limitedUrl } = await limitedServer.listen(0, "127.0.0.1");
    const { rawToken: limAdminTok } = await limitedServer.identity.bootstrapAdmin({ id: "admin-lim" });

    try {
      // Propose API with maxRows = 100 > maxMaxRows (50) -> Rejected
      const propRes = await jsonFetch(`${limitedUrl}/manage/apis/over-limit/candidates`, {
        method: "POST",
        headers: { Authorization: `Bearer ${limAdminTok}` },
        body: {
          definition: {
            api: {
              id: "over-limit",
              name: "Over Limit API",
              description: "Testing server-side maxMaxRows",
              path: "/over",
              method: "GET",
              operation: "SELECT",
              dataSource: "default",
              limits: { maxRows: 100, timeoutMs: 3000 }
            },
            sql: "SELECT 1;",
            params: [],
            fields: [{ name: "x", type: "INTEGER", permission: "Allowed" }]
          }
        }
      });
      assert.equal(propRes.status, 400);
      assert.equal(propRes.body.code, CODES.SQLAPI_DEFINITION_INVALID);

      // Verify execution truncation
      mockPg.seedMockTable("default", "bulk_table", Array.from({ length: 80 }, (_, i) => ({ id: i, name: `row_${i}` })));
      await limitedServer.store.datasources.create({
        id: "default",
        name: "Default PG",
        dialect: "postgresql",
        status: "active",
        connection: { host: "127.0.0.1", port: 5432, database: "testdb" }
      });
      const candidateRes = await limitedServer.publication.propose({
        apiId: "bulk-api",
        definition: {
          api: {
            id: "bulk-api",
            name: "Bulk API",
            description: "Bulk data API",
            path: "/bulk",
            method: "GET",
            operation: "SELECT",
            dataSource: "default",
            limits: { maxRows: 50, timeoutMs: 3000 }
          },
          sql: "SELECT id, name FROM bulk_table;",
          params: [],
          fields: [
            { name: "id", type: "INTEGER", permission: "Allowed" },
            { name: "name", type: "TEXT", permission: "Allowed" }
          ]
        },
        proposedBy: { id: "admin-lim", roles: [ROLES.PLATFORM_ADMIN] }
      });
      await limitedServer.publication.approve({
        candidateId: candidateRes.candidate.id,
        reviewer: { id: "reviewer-lim", roles: [ROLES.REVIEWER, ROLES.PLATFORM_ADMIN] },
        decision: "approve"
      });
      await limitedServer.publication.activate({
        candidateId: candidateRes.candidate.id,
        actor: { id: "admin-lim", roles: [ROLES.PLATFORM_ADMIN] }
      });

      const consumer = await limitedServer.identity.createConsumer({ name: "Bulk Consumer", kind: "system" });
      const cred = await limitedServer.identity.issueConsumerCredential(consumer.id, { name: "Bulk Key" });
      await limitedServer.store.bindings.create({
        consumerId: consumer.id,
        apiId: "bulk-api",
        environment: "prod",
        allowedFields: ["id", "name"]
      });

      const execRes = await limitedServer.execution.execute({
        credentialToken: cred.rawSecret,
        apiId: "bulk-api",
        params: {}
      });
      assert.equal(execRes.data.length, 50, "Rows must be truncated to maxMaxRows 50");
      assert.equal(execRes.meta.truncated, true, "truncated flag must be true");
    } finally {
      await limitedServer.close();
    }
  });

  // 9. cors.enabled=false 时 /svc/** 不返回 CORS 头
  test("9: When cors.enabled=false, /svc/** does not return CORS headers", async () => {
    const corsServer = createStudioServer({
      ephemeral: true,
      config: {
        environment: "prod",
        cors: { enabled: false },
        allowedHosts: ["127.0.0.1", "localhost"]
      }
    });
    const { url: corsUrl } = await corsServer.listen(0, "127.0.0.1");
    try {
      const res = await jsonFetch(`${corsUrl}/svc/test/v1`, {
        headers: { Origin: "http://attacker.example.com" }
      });
      const acao = res.headers.get("access-control-allow-origin");
      assert.equal(acao, null, "CORS header must NOT be returned when cors.enabled is false");
    } finally {
      await corsServer.close();
    }
  });

  // 10. 保留策略清理任务删除过期 invocation / audit 并写审计
  test("10: Retention purge task deletes expired records and logs audit event", async () => {
    const retServer = createStudioServer({
      ephemeral: true,
      config: {
        retention: { invocationsDays: 30, auditEventsDays: 90 },
        allowedHosts: ["127.0.0.1", "localhost"]
      }
    });
    try {
      // A single-instance deployment now runs its scheduled jobs for real, so
      // the retention job may purge at startup. Wait for readiness first, which
      // is what puts the startup run behind us, and only then seed — otherwise
      // the seeded records could be deleted by the startup purge before the
      // explicit call below gets to count them.
      await retServer.ready;

      // Seed old invocation (100 days ago) and fresh invocation (1 day ago)
      const oldDate = new Date(Date.now() - 100 * 24 * 60 * 60 * 1000).toISOString();
      const freshDate = new Date(Date.now() - 1 * 24 * 60 * 60 * 1000).toISOString();

      await retServer.store.invocations.create({ apiId: "old", at: oldDate });
      await retServer.store.invocations.create({ apiId: "fresh", at: freshDate });

      await retServer.store.auditEvents.create({ action: "old_action", at: oldDate });
      await retServer.store.auditEvents.create({ action: "fresh_action", at: freshDate });

      const purgeRes = await retServer.executeRetentionPurge();
      assert.ok(purgeRes.purgedInvocations >= 1);
      assert.ok(purgeRes.purgedAudit >= 1);

      // Verify old invocation is gone, fresh remains
      const remainingInvs = await retServer.store.invocations.list();
      assert.equal(remainingInvs.some((i) => i.apiId === "old"), false);
      assert.equal(remainingInvs.some((i) => i.apiId === "fresh"), true);

      // Verify retention.purge audit event was written
      const purgeAudits = await retServer.store.auditEvents.list({ action: "retention.purge" });
      assert.ok(purgeAudits.length > 0, "Purge must write retention.purge audit event");
    } finally {
      await retServer.close();
    }
  });

  // 11. /manage/settings 与配置文件一致；未知配置键启动失败
  test("11: /manage/settings matches config; unknown config key fails fast", async () => {
    const yamlPath = path.join(tmpDir, "server-custom.yaml");
    fs.writeFileSync(
      yamlPath,
      `
environment: "staging"
limits:
  defaultMaxRows: 88
  maxMaxRows: 888
cors:
  enabled: true
  allowedOrigins: ["https://trusted.corp"]
`
    );

    const loaded = loadServerConfig(yamlPath);
    assert.equal(loaded.config.environment, "staging");
    assert.equal(loaded.config.limits.defaultMaxRows, 88);

    const cfgServer = createStudioServer({
      configFile: yamlPath,
      ephemeral: true,
      allowedHosts: ["127.0.0.1", "localhost"]
    });
    const { url: cfgUrl } = await cfgServer.listen(0, "127.0.0.1");
    const { rawToken: cfgAdminTok } = await cfgServer.identity.bootstrapAdmin({ id: "cfg-admin" });

    try {
      const res = await jsonFetch(`${cfgUrl}/manage/settings`, {
        headers: { Authorization: `Bearer ${cfgAdminTok}` }
      });
      assert.equal(res.status, 200);
      assert.equal(res.body.environment, "staging");
      assert.equal(res.body.limits.defaultMaxRows, 88);
      assert.equal(res.body.limits.maxMaxRows, 888);
      assert.equal(res.body.cors.enabled, true);
      assert.equal(res.body.configSource, "file");

      // Unknown key rejected
      const badYaml = path.join(tmpDir, "bad-key.yaml");
      fs.writeFileSync(badYaml, "unknown_random_key: 12345\n");
      assert.throws(
        () => loadServerConfig(badYaml),
        (err) => err.code === CODES.SQLAPI_VALIDATION_FAILED
      );
    } finally {
      await cfgServer.close();
    }
  });

  // 12. SQLite：旧 schema 迁移、WAL 生效、user_version 高于代码版本时拒绝启动、release 定义不可 UPDATE
  test("12: SQLite WAL enabled, higher user_version rejected, and release immutable trigger", () => {
    const dbFile = path.join(tmpDir, "test-sqlite-wal.sqlite");
    const store = createSqliteStore(dbFile);

    // 1. WAL mode
    const pragmaRow = store.db.prepare("PRAGMA journal_mode;").get();
    const mode = Object.values(pragmaRow)[0].toLowerCase();
    assert.equal(mode, "wal", "SQLite should be configured with WAL journal mode");

    // 2. Releases immutable trigger
    store.db
      .prepare(
        `INSERT INTO releases (api_id, release_no, candidate_id, definition_hash, data)
         VALUES ('api-imm', 1, 'cand-1', 'hash123', '{"sql":"SELECT 1"}')`
      )
      .run();

    assert.throws(
      () => {
        store.db.prepare("UPDATE releases SET definition_hash = 'hacked' WHERE api_id = 'api-imm'").run();
      },
      /Releases are immutable/
    );

    store.close();

    // 3. user_version higher than current code version rejected
    const hackedDbFile = path.join(tmpDir, "higher-version.sqlite");
    const dbHacked = createSqliteStore(hackedDbFile);
    dbHacked.db.exec("PRAGMA user_version = 999;");
    dbHacked.close();

    assert.throws(
      () => {
        createSqliteStore(hackedDbFile);
      },
      (err) => err.code === CODES.SQLAPI_VALIDATION_FAILED
    );
  });

  // 13. grep -R "tests/" src/ 为空
  test("13: src/ contains zero references to tests/", () => {
    function scanDir(dir) {
      const results = [];
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const fullPath = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          results.push(...scanDir(fullPath));
        } else if (entry.isFile()) {
          const content = fs.readFileSync(fullPath, "utf8");
          if (content.includes("tests/")) {
            results.push(fullPath);
          }
        }
      }
      return results;
    }

    const srcDir = path.resolve(__dirname, "../../src");
    const offending = scanDir(srcDir);
    assert.deepEqual(offending, [], `src/ must not contain any references to tests/: ${offending.join(", ")}`);
  });

  // 14. 无法降权/停用最后一个 platform-admin；审计中无 connection.password
  test("14: Cannot demote/disable the last platform-admin; audit log contains no password", async () => {
    // There is only one platform-admin (admin-root)
    const resDemote = await jsonFetch(`${serverUrl}/manage/accounts/admin-root`, {
      method: "PATCH",
      headers: { Authorization: `Bearer ${adminToken}` },
      body: { roles: [ROLES.DEVELOPER_OWNER] }
    });
    assert.equal(resDemote.status, 403, "Demoting last platform-admin must return 403");

    const resDisable = await jsonFetch(`${serverUrl}/manage/accounts/admin-root`, {
      method: "PATCH",
      headers: { Authorization: `Bearer ${adminToken}` },
      body: { status: "disabled" }
    });
    assert.equal(resDisable.status, 403, "Disabling last platform-admin must return 403");

    // Check audit events for passwords
    const audits = await serverInstance.store.auditEvents.list({ limit: 100 });
    for (const event of audits) {
      const str = JSON.stringify(event);
      assert.equal(str.includes("supersecretpassword"), false, "Audit logs must NEVER contain plaintext passwords");
    }
  });

  // 15. 审计写入失败时管理操作不会"静默成功"
  test("15: Management operations fail if audit logging fails", async () => {
    // Temporarily replace auditEvents.create with throwing function
    const origCreate = serverInstance.store.auditEvents.create;
    serverInstance.store.auditEvents.create = async () => {
      throw new Error("Audit log disk full simulation");
    };

    try {
      const res = await jsonFetch(`${serverUrl}/manage/consumers`, {
        method: "POST",
        headers: { Authorization: `Bearer ${adminToken}` },
        body: { id: "failing-audit-consumer", name: "Fail Consumer" }
      });
      assert.ok(res.status >= 500, "Operation must fail with 5xx when audit write fails");
    } finally {
      serverInstance.store.auditEvents.create = origCreate;
    }
  });

  // 16. 非回环监听且无 TLS 声明 -> 启动失败
  test("16: Listening on non-loopback address without TLS or allowInsecureHttp fails", async () => {
    const pubServer = createStudioServer({
      ephemeral: true,
      allowedHosts: ["127.0.0.1", "localhost"]
    });
    try {
      await assert.rejects(
        () => pubServer.listen(0, "0.0.0.0"),
        (err) => err.code === CODES.SQLAPI_VALIDATION_FAILED
      );
    } finally {
      await pubServer.close();
    }
  });
});
