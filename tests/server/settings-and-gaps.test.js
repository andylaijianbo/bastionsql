const { test, describe, before, after } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const { spawn } = require("node:child_process");
const { createStudioServer } = require("../../src/server");
const { createSqliteStore } = require("../../src/server/store/sqlite");
const { createMockPgAdapter } = require("../helpers/mock-datasource");
const { CODES, KernelError } = require("../../src/kernel/errors");
const { ROLES } = require("../../src/kernel/roles");
const { analyzeSql, extractPlaceholders, validateConsumptionSql } = require("../../src/kernel/sql");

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

describe("Section 7: 16 Mandatory Review & Settings Gap Regression Tests", () => {
  let tmpDir;

  before(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "dataapi-gap-tests-"));
  });

  after(() => {
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {}
  });

  // 1. 无 NODE_ENV、无密钥启动 -> 抛错；不存在默认密钥回退
  test("T1: Starting server without secrets and without DATAAPI_DEV_INSECURE throws fail-fast error", async () => {
    const script = `
      delete process.env.DATAAPI_SECRET_KEY;
      delete process.env.DATAAPI_PARAM_HASH_KEY;
      delete process.env.DATAAPI_DEV_INSECURE;
      delete process.env.NODE_ENV;
      const { createStudioServer } = require('./src/server');
      try {
        createStudioServer();
        console.log('UNEXPECTED_SUCCESS');
      } catch (err) {
        console.log('EXPECTED_FAIL:' + err.code + ':' + err.message);
      }
    `;
    const child = spawn(process.execPath, ["-e", script], {
      cwd: path.resolve(__dirname, "../.."),
      env: {
        SystemRoot: process.env.SystemRoot,
        PATH: process.env.PATH
      }
    });
    let out = "";
    child.stdout.on("data", (d) => (out += d.toString()));
    child.stderr.on("data", (d) => (out += d.toString()));
    await new Promise((r) => child.on("close", r));

    assert.ok(out.includes("EXPECTED_FAIL:SQLAPI_VALIDATION_FAILED"));
    assert.ok(out.includes("Production security requirements failed"));
    assert.ok(!out.includes("UNEXPECTED_SUCCESS"));
  });

  // 2. 数据源 id='default' 未真实配置 -> SQLAPI_DATASOURCE_UNAVAILABLE，无假数据
  test("T2: Datasource id='default' without real connection throws SQLAPI_DATASOURCE_UNAVAILABLE, no fake data", async () => {
    const server = createStudioServer({
      ephemeral: true,
      datasources: null
    });

    await assert.rejects(
      () => server.datasources.executeQuery("default", { sql: "SELECT * FROM accounts", params: {} }),
      (err) => {
        assert.equal(err.code, CODES.SQLAPI_DATASOURCE_UNAVAILABLE);
        return true;
      }
    );
  });

  // 3. developer 在 debug 中传 sql/dataSource -> 被拒 (400)；debug 走字段权限并写审计
  test("T3: Developer in debug cannot supply arbitrary sql/dataSource in body; debug respects field permissions and writes audit", async () => {
    const mockAdapter = createMockPgAdapter();
    const server = createStudioServer({
      ephemeral: true,
      datasourceAdapters: { postgresql: mockAdapter }
    });
    const { url, close } = await server.listen(0);

    try {
      mockAdapter.seedMockTable("pg-ds", "users", [
        { id: "u-1", name: "Alice", email: "alice@example.com", ssn: "000-11-2222" }
      ]);
      await server.store.datasources.create({
        id: "pg-ds",
        name: "Users DB",
        dialect: "postgresql",
        status: "connected"
      });

      await server.store.accounts.create({
        id: "dev-dan",
        name: "Dan Developer",
        team: "core-team",
        roles: [ROLES.DEVELOPER_OWNER]
      });
      const tok = await server.identity.issueAuthorToken({ accountId: "dev-dan" });

      await server.store.apis.upsert({
        id: "api-lookup",
        name: "User Lookup",
        ownerTeam: "core-team",
        owner: "dev-dan"
      });

      const candRes = await server.publication.propose({
        apiId: "api-lookup",
        definition: {
          api: {
            name: "User Lookup",
            description: "Look up users",
            path: "/users/lookup",
            method: "GET",
            dataSource: "pg-ds",
            owner: "core-team",
            limits: { timeoutMs: 3000, maxRows: 100 }
          },
          sql: "SELECT id, name, email, ssn FROM users WHERE id = :id",
          params: [{ name: "id", type: "TEXT", required: true, description: "User ID" }],
          fields: [
            { name: "id", type: "TEXT", permission: "Allowed", description: "User ID" },
            { name: "name", type: "TEXT", permission: "Allowed", description: "Name" },
            { name: "email", type: "TEXT", permission: "Allowed", description: "Email" },
            { name: "ssn", type: "TEXT", permission: "Denied", description: "Social security" }
          ]
        },
        proposedBy: { id: "dev-dan", roles: [ROLES.PLATFORM_ADMIN] }
      });
      const candidate = candRes.candidate;

      // 3a. Reject arbitrary SQL in debug body
      const resBadSql = await jsonFetch(`${url}/manage/apis/${candidate.apiId}/debug`, {
        method: "POST",
        headers: { Authorization: `Bearer ${tok.token}` },
        body: { sql: "SELECT * FROM users", params: { id: "u-1" } }
      });
      assert.equal(resBadSql.status, 400);
      assert.equal(resBadSql.body?.code, CODES.SQLAPI_VALIDATION_FAILED);

      // 3b. Reject arbitrary dataSource in debug body
      const resBadDs = await jsonFetch(`${url}/manage/apis/${candidate.apiId}/debug`, {
        method: "POST",
        headers: { Authorization: `Bearer ${tok.token}` },
        body: { dataSource: "other-ds", params: { id: "u-1" } }
      });
      assert.equal(resBadDs.status, 400);
      assert.equal(resBadDs.body?.code, CODES.SQLAPI_VALIDATION_FAILED);

      // 3c. Debug with Denied field in fields query/request returns 403 SQLAPI_FIELD_DENIED
      const resDenied = await jsonFetch(`${url}/manage/apis/${candidate.apiId}/debug`, {
        method: "POST",
        headers: { Authorization: `Bearer ${tok.token}` },
        body: { params: { id: "u-1" }, fields: ["id", "ssn"] }
      });
      assert.equal(resDenied.status, 403);
      assert.equal(resDenied.body?.code, CODES.SQLAPI_FIELD_DENIED);

      // 3d. Valid debug call executes safely and writes invocation audit record
      const resOk = await jsonFetch(`${url}/manage/apis/${candidate.apiId}/debug`, {
        method: "POST",
        headers: { Authorization: `Bearer ${tok.token}` },
        body: { params: { id: "u-1" }, fields: ["id", "name"] }
      });
      assert.equal(resOk.status, 200);
      assert.equal(resOk.body?.rows, "1");
      assert.equal(resOk.body?.resultRows?.length, 1);
      assert.equal(resOk.body?.resultRows[0]?.name, "Alice");
      assert.equal(resOk.body?.resultRows[0]?.ssn, undefined);

      const invs = await server.store.invocations.list({ apiId: candidate.apiId });
      assert.ok(invs.some((i) => i.channel === "debug"));
    } finally {
      await close();
    }
  });

  // 4. 跨团队 owner 对他队 API 的 propose/activate/rollback/debug/invocations -> 403/空
  test("T4: Cross-team owner cannot propose/activate/rollback/debug/view invocations of another team's API", async () => {
    const server = createStudioServer({ ephemeral: true });
    const { url, close } = await server.listen(0);

    try {
      await server.store.accounts.create({
        id: "alice-team-a",
        name: "Alice A",
        team: "team-a",
        roles: [ROLES.DEVELOPER, ROLES.BUSINESS_OWNER]
      });
      await server.store.accounts.create({
        id: "bob-team-b",
        name: "Bob B",
        team: "team-b",
        roles: [ROLES.DEVELOPER, ROLES.BUSINESS_OWNER]
      });

      const tokenA = (await server.identity.issueAuthorToken({ accountId: "alice-team-a" })).token;
      const tokenB = (await server.identity.issueAuthorToken({ accountId: "bob-team-b" })).token;

      await server.store.apis.upsert({
        id: "api-team-a",
        name: "Team A Payments",
        ownerTeam: "team-a",
        owner: "alice-team-a"
      });

      const candARes = await server.publication.propose({
        apiId: "api-team-a",
        definition: {
          api: {
            name: "Team A Payments",
            description: "Payment service for team A",
            path: "/team-a/pay",
            method: "GET",
            dataSource: "pg-ds",
            owner: "team-a",
            limits: { timeoutMs: 3000, maxRows: 100 }
          },
          sql: "SELECT 1 AS val",
          params: [],
          fields: [{ name: "val", type: "INTEGER", permission: "Allowed", description: "Val" }]
        },
        proposedBy: { id: "alice-team-a", roles: [ROLES.PLATFORM_ADMIN] }
      });
      const candA = candARes.candidate;

      // 4a. Bob (team-b) proposing candidate to Team A's API -> 403
      const resPropose = await jsonFetch(`${url}/manage/apis/${candA.apiId}/candidates`, {
        method: "POST",
        headers: { Authorization: `Bearer ${tokenB}` },
        body: {
          definition: {
            api: {
              name: "Team A Payments",
              description: "Payment service for team A",
              path: "/team-a/pay",
              method: "GET",
              dataSource: "pg-ds",
              owner: "team-a",
              limits: { timeoutMs: 3000, maxRows: 100 }
            },
            sql: "SELECT 2 AS val",
            params: [],
            fields: [{ name: "val", type: "INTEGER", permission: "Allowed", description: "Val" }]
          }
        }
      });
      assert.equal(resPropose.status, 403);
      assert.equal(resPropose.body?.code, CODES.SQLAPI_FORBIDDEN);

      // 4b. Bob activating candidate of Team A's API -> 403
      const resActivate = await jsonFetch(`${url}/manage/candidates/${candA.id}/activate`, {
        method: "POST",
        headers: { Authorization: `Bearer ${tokenB}` }
      });
      assert.equal(resActivate.status, 403);
      assert.equal(resActivate.body?.code, CODES.SQLAPI_FORBIDDEN);

      // 4c. Bob running debug on Team A's API -> 403
      const resDebug = await jsonFetch(`${url}/manage/apis/${candA.apiId}/debug`, {
        method: "POST",
        headers: { Authorization: `Bearer ${tokenB}` },
        body: { params: {} }
      });
      assert.equal(resDebug.status, 403);
      assert.equal(resDebug.body?.code, CODES.SQLAPI_FORBIDDEN);

      // 4d. Bob querying invocations of Team A's API -> 403
      const resInvs = await jsonFetch(`${url}/manage/invocations?apiId=${candA.apiId}`, {
        headers: { Authorization: `Bearer ${tokenB}` }
      });
      assert.equal(resInvs.status, 403);
      assert.equal(resInvs.body?.code, CODES.SQLAPI_FORBIDDEN);

      // 4e. Bob listing APIs only sees his team's APIs, not Team A's
      const resList = await jsonFetch(`${url}/manage/apis`, {
        headers: { Authorization: `Bearer ${tokenB}` }
      });
      assert.equal(resList.status, 200);
      assert.ok(!resList.body.some((api) => api.id === candA.apiId));
    } finally {
      await close();
    }
  });

  // 5. 角色名含 'platform' 的非规范角色不能获得 platform 权限
  test("T5: Role containing 'platform' substring (e.g. 'platform-viewer') does not grant platform-admin permissions", async () => {
    const server = createStudioServer({ ephemeral: true });
    const { url, close } = await server.listen(0);

    try {
      await server.store.accounts.create({
        id: "attacker-user",
        name: "Attacker",
        team: "security",
        roles: ["platform-viewer", "custom-platform-user"]
      });
      const tok = (await server.identity.issueAuthorToken({ accountId: "attacker-user" })).token;

      const resAccounts = await jsonFetch(`${url}/manage/accounts`, {
        headers: { Authorization: `Bearer ${tok}` }
      });
      assert.equal(resAccounts.status, 403);
      assert.equal(resAccounts.body?.code, CODES.SQLAPI_FORBIDDEN);

      const resAudit = await jsonFetch(`${url}/manage/audit`, {
        headers: { Authorization: `Bearer ${tok}` }
      });
      assert.equal(resAudit.status, 403);
      assert.equal(resAudit.body?.code, CODES.SQLAPI_FORBIDDEN);
    } finally {
      await close();
    }
  });

  // 6. 创建 binding/consumer 时 body 中的内部字段被忽略
  test("T6: Internal fields (revokedAt, approvedBy, etc.) in body are stripped when creating consumers and bindings", async () => {
    const server = createStudioServer({ ephemeral: true });
    const { url, close } = await server.listen(0);

    try {
      await server.store.accounts.create({
        id: "sec-admin",
        name: "Sec Admin",
        team: "platform",
        roles: [ROLES.SECURITY_OFFICER, ROLES.PLATFORM_ADMIN]
      });
      const adminTok = (await server.identity.issueAuthorToken({ accountId: "sec-admin" })).token;

      const resConsumer = await jsonFetch(`${url}/manage/consumers`, {
        method: "POST",
        headers: { Authorization: `Bearer ${adminTok}` },
        body: {
          id: "consumer-malicious",
          name: "Test App",
          kind: "system",
          team: "core",
          revokedAt: "2020-01-01T00:00:00.000Z"
        }
      });
      assert.ok(resConsumer.status === 200 || resConsumer.status === 201);
      assert.equal(resConsumer.body?.revokedAt, undefined);

      const savedConsumer = await server.store.consumers.get("consumer-malicious");
      assert.ok(!savedConsumer.revokedAt);

      await server.store.apis.upsert({ id: "api-test", name: "Test API" });

      const resBinding = await jsonFetch(`${url}/manage/bindings`, {
        method: "POST",
        headers: { Authorization: `Bearer ${adminTok}` },
        body: {
          consumerId: "consumer-malicious",
          apiId: "api-test",
          environment: "prod",
          allowedFields: ["id"],
          revokedAt: "2020-01-01T00:00:00.000Z"
        }
      });
      assert.ok(resBinding.status === 200 || resBinding.status === 201);
      assert.equal(resBinding.body?.revokedAt, undefined);

      const savedBinding = await server.store.bindings.get(resBinding.body.id);
      assert.ok(!savedBinding.revokedAt);
    } finally {
      await close();
    }
  });

  // 7. dataapi server bootstrap 只在空库可用；二次执行失败
  test("T7: bootstrapAdmin is only permitted once on empty store; second attempt throws SQLAPI_FORBIDDEN", async () => {
    const memStore = createSqliteStore(":memory:");
    const identity = serverModuleCreateIdentity(memStore);

    const bootResult = await identity.bootstrapAdmin({ id: "first-admin", name: "Initial Administrator" });
    assert.ok(bootResult.token.startsWith("dpat_"));
    assert.equal(bootResult.account.id, "first-admin");
    assert.ok(bootResult.account.roles.includes(ROLES.PLATFORM_ADMIN));

    await assert.rejects(
      () => identity.bootstrapAdmin({ id: "second-admin", name: "Second Administrator" }),
      (err) => err instanceof KernelError && err.code === CODES.SQLAPI_FORBIDDEN
    );
  });

  // 8. 账号停用后其 token 立即 401
  test("T8: Disabled account immediately invalidates all author tokens with 401", async () => {
    const server = createStudioServer({ ephemeral: true });
    const { url, close } = await server.listen(0);

    try {
      await server.store.accounts.create({
        id: "user-to-disable",
        name: "Temp User",
        team: "platform",
        status: "active",
        roles: [ROLES.DEVELOPER]
      });
      const tok = (await server.identity.issueAuthorToken({ accountId: "user-to-disable" })).token;

      const res1 = await jsonFetch(`${url}/manage/apis`, {
        headers: { Authorization: `Bearer ${tok}` }
      });
      assert.equal(res1.status, 200);

      await server.store.accounts.update("user-to-disable", { status: "disabled" });

      const res2 = await jsonFetch(`${url}/manage/apis`, {
        headers: { Authorization: `Bearer ${tok}` }
      });
      assert.equal(res2.status, 401);
      assert.equal(res2.body?.code, CODES.SQLAPI_UNAUTHENTICATED);
    } finally {
      await close();
    }
  });

  // 9. token 过期 / 吊销 -> 401；lastUsedAt 更新
  test("T9: Expired or revoked token returns 401; authenticating with valid token updates lastUsedAt", async () => {
    const server = createStudioServer({ ephemeral: true });
    const { url, close } = await server.listen(0);

    try {
      await server.store.accounts.create({
        id: "active-user",
        name: "Active User",
        team: "platform",
        status: "active",
        roles: [ROLES.DEVELOPER]
      });

      // 9a. Expired token. R207-02: the service now refuses to MINT an
      // already-expired token, so the expiry path is exercised with a stored
      // row that expired after it was issued.
      const { sha256: hashToken } = require("../../src/server/identity");
      const tokToExpire = await server.identity.issueAuthorToken({ accountId: "active-user" });
      await server.store.authorTokens.update(hashToken(tokToExpire.token), {
        expiresAt: new Date(Date.now() - 100000).toISOString()
      });
      const resExp = await jsonFetch(`${url}/manage/apis`, {
        headers: { Authorization: `Bearer ${tokToExpire.token}` }
      });
      assert.equal(resExp.status, 401);

      // An explicit past expiry is refused at issue time instead of creating a
      // credential that can never authenticate.
      await assert.rejects(
        () => server.identity.issueAuthorToken({ accountId: "active-user", expiresAt: new Date(Date.now() - 100000).toISOString() }),
        /future/
      );

      // 9b. Revoked token
      const tokToRevoke = await server.identity.issueAuthorToken({ accountId: "active-user" });
      await server.identity.revokeAuthorToken(tokToRevoke.id);
      const resRev = await jsonFetch(`${url}/manage/apis`, {
        headers: { Authorization: `Bearer ${tokToRevoke.token}` }
      });
      assert.equal(resRev.status, 401);

      // 9c. Valid token updates lastUsedAt
      const validTok = await server.identity.issueAuthorToken({ accountId: "active-user" });
      const recordBefore = await server.store.authorTokens.getById(validTok.id);
      assert.ok(!recordBefore.lastUsedAt);

      const resValid = await jsonFetch(`${url}/manage/apis`, {
        headers: { Authorization: `Bearer ${validTok.token}` }
      });
      assert.equal(resValid.status, 200);

      const recordAfter = await server.store.authorTokens.getById(validTok.id);
      assert.ok(recordAfter.lastUsedAt !== null && recordAfter.lastUsedAt !== undefined);
      assert.ok(new Date(recordAfter.lastUsedAt).getTime() > 0);
    } finally {
      await close();
    }
  });

  // 10. 数据源：改/删/测试连接/轮换凭据；被 active release 引用时拒绝删除
  test("T10: Datasource update/rotate/test/delete endpoints, and reject deletion when referenced by active release", async () => {
    const mockAdapter = createMockPgAdapter();
    const server = createStudioServer({
      ephemeral: true,
      datasourceAdapters: { postgresql: mockAdapter }
    });
    const { url, close } = await server.listen(0);

    try {
      await server.store.accounts.create({
        id: "admin-ds",
        name: "Admin",
        team: "platform",
        roles: [ROLES.PLATFORM_ADMIN]
      });
      const adminTok = (await server.identity.issueAuthorToken({ accountId: "admin-ds" })).token;

      // 10a. Register datasource
      const resReg = await jsonFetch(`${url}/manage/datasources`, {
        method: "POST",
        headers: { Authorization: `Bearer ${adminTok}` },
        body: { id: "ds-rotate", name: "Rotate DB", dialect: "postgresql" }
      });
      assert.ok(resReg.status === 200 || resReg.status === 201);

      // 10b. Update / Credential rotation
      const resPatch = await jsonFetch(`${url}/manage/datasources/ds-rotate`, {
        method: "PATCH",
        headers: { Authorization: `Bearer ${adminTok}` },
        body: {
          name: "Rotated DB Name",
          connection: { host: "127.0.0.1", port: 5432, user: "new_user", password: "NewSecretPassword!" }
        }
      });
      assert.equal(resPatch.status, 200);
      assert.equal(resPatch.body?.name, "Rotated DB Name");

      // 10c. Test connection endpoint
      const resTest = await jsonFetch(`${url}/manage/datasources/ds-rotate/test`, {
        method: "POST",
        headers: { Authorization: `Bearer ${adminTok}` }
      });
      assert.equal(resTest.status, 200);
      assert.equal(resTest.body?.ok, true);

      // 10d. Active release referencing datasource blocks deletion
      await server.store.apis.upsert({ id: "api-locked", name: "Locked API", activeReleaseNo: 1 });
      await server.store.releases.create({
        apiId: "api-locked",
        releaseNo: 1,
        candidateId: "c-1",
        definitionHash: "sha256:111",
        activatedBy: "admin",
        definition: {
          api: { name: "Locked API", dataSource: "ds-rotate" },
          sql: "SELECT 1"
        }
      });

      const resDelBlocked = await jsonFetch(`${url}/manage/datasources/ds-rotate`, {
        method: "DELETE",
        headers: { Authorization: `Bearer ${adminTok}` }
      });
      assert.equal(resDelBlocked.status, 400);
      assert.equal(resDelBlocked.body?.code, CODES.SQLAPI_VALIDATION_FAILED);

      // 10e. Deletion succeeds when reference is cleared
      await server.store.apis.upsert({ id: "api-locked", name: "Locked API", activeReleaseNo: null });
      const resDelOk = await jsonFetch(`${url}/manage/datasources/ds-rotate`, {
        method: "DELETE",
        headers: { Authorization: `Bearer ${adminTok}` }
      });
      assert.equal(resDelOk.status, 200);
      assert.equal(resDelOk.body?.deleted, true);
    } finally {
      await close();
    }
  });

  // 11. 所有管理写操作产生 audit_events，且不含 token / 密码明文
  test("T11: All management write operations generate audit_events without plaintext secrets", async () => {
    const server = createStudioServer({ ephemeral: true });
    const { url, close } = await server.listen(0);

    try {
      await server.store.accounts.create({
        id: "platform-lead",
        name: "Lead",
        team: "platform",
        roles: [ROLES.PLATFORM_ADMIN, ROLES.SECURITY_OFFICER]
      });
      const tok = (await server.identity.issueAuthorToken({ accountId: "platform-lead" })).token;

      await jsonFetch(`${url}/manage/consumers`, {
        method: "POST",
        headers: { Authorization: `Bearer ${tok}` },
        body: { id: "audit-consumer", name: "Audit App", kind: "system", team: "finance" }
      });

      const resCred = await jsonFetch(`${url}/manage/consumers/audit-consumer/credentials`, {
        method: "POST",
        headers: { Authorization: `Bearer ${tok}` }
      });
      const issuedRawToken = resCred.body?.rawSecret || resCred.body?.token;
      assert.ok(issuedRawToken);

      const resAudit = await jsonFetch(`${url}/manage/audit`, {
        headers: { Authorization: `Bearer ${tok}` }
      });
      assert.equal(resAudit.status, 200);
      const events = resAudit.body;

      assert.ok(events.length > 0);
      assert.ok(events.some((e) => e.action.includes("consumer")));
      assert.ok(events.some((e) => e.action.includes("credential")));

      for (const e of events) {
        const str = JSON.stringify(e);
        assert.ok(!str.includes(issuedRawToken), "Plaintext credential leaked in audit log!");
        assert.ok(!str.includes("SuperSecretPassword"), "Plaintext password leaked in audit log!");
      }
    } finally {
      await close();
    }
  });

  // 12. 重启 (sqlite 文件) 后 release / binding / invocation / audit 仍在
  test("T12: SQLite store persists releases, bindings, invocations, and audit_events across restarts", async () => {
    const sqliteTestPath = path.join(tmpDir, "persist-restart.sqlite");

    {
      const store1 = createSqliteStore(sqliteTestPath);
      await store1.releases.create({
        apiId: "api-persist",
        releaseNo: 1,
        candidateId: "c-persist",
        definitionHash: "sha256:abc",
        activatedBy: "alice",
        definition: { api: { name: "Persist API" }, sql: "SELECT 1", fields: [{ name: "c1" }] }
      });

      await store1.bindings.create({
        id: "bind-persist",
        consumerId: "c-100",
        apiId: "api-persist",
        environment: "prod",
        allowedFields: ["c1"]
      });

      await store1.invocations.create({
        id: "inv-persist",
        apiId: "api-persist",
        consumerId: "c-100",
        channel: "http",
        outcome: "OK",
        paramHash: "hmac-12345",
        durationMs: 12
      });

      await store1.auditEvents.create({
        id: "aud-persist",
        actorId: "alice",
        action: "create_binding",
        targetType: "binding",
        targetId: "bind-persist",
        summary: "Binding created"
      });

      store1.close();
    }

    {
      const store2 = createSqliteStore(sqliteTestPath);

      const rel = await store2.releases.get("api-persist", 1);
      assert.ok(rel);
      assert.equal(rel.apiId, "api-persist");
      assert.equal(rel.definition?.api?.name, "Persist API");

      const bind = await store2.bindings.get("bind-persist");
      assert.ok(bind);
      assert.equal(bind.consumerId, "c-100");
      assert.deepEqual(bind.allowedFields, ["c1"]);

      const invs = await store2.invocations.list({ apiId: "api-persist" });
      assert.ok(invs.some((i) => i.id === "inv-persist"));

      const auds = await store2.auditEvents.list({ targetType: "binding" });
      assert.ok(auds.some((a) => a.id === "aud-persist"));

      store2.close();
    }
  });

  // 13. /healthz、/readyz 可用，store 异常时 /readyz 失败 (503)
  test("T13: GET /healthz and /readyz probes function correctly, /readyz returns 503 if store check fails", async () => {
    let storeHealthy = true;
    const mockStore = {
      apis: {
        list: async () => {
          if (!storeHealthy) throw new Error("Database connection lost");
          return [];
        }
      },
      accounts: { list: async () => [] },
      authorTokens: { list: async () => [] },
      datasources: { list: async () => [] },
      consumers: { list: async () => [] },
      bindings: { list: async () => [] },
      invocations: { list: async () => [] },
      auditEvents: { list: async () => [] }
    };

    const server = createStudioServer({ store: mockStore });
    const { url, close } = await server.listen(0);

    try {
      const resHealth = await jsonFetch(`${url}/healthz`);
      assert.equal(resHealth.status, 200);
      assert.equal(resHealth.body?.status, "ok");

      const resReadyOk = await jsonFetch(`${url}/readyz`);
      assert.equal(resReadyOk.status, 200);
      assert.equal(resReadyOk.body?.status, "ready");

      storeHealthy = false;
      const resReadyErr = await jsonFetch(`${url}/readyz`);
      assert.equal(resReadyErr.status, 503);
      assert.equal(resReadyErr.body?.status, "unhealthy");
    } finally {
      await close();
    }
  });

  // 14. 字面量/注释中的 INTO、nextval(、:x 不误判
  test("T14: SQL analysis does not trigger false positives on keywords inside string literals or comments", () => {
    const sqlWithLiteral = "SELECT id, name FROM users WHERE notes = 'SELECT INTO backup' AND code = 'nextval(my_seq)'";
    const res1 = analyzeSql(sqlWithLiteral, { dialect: "postgresql" });
    assert.equal(res1.isValid, true);
    assert.equal(res1.isReadOnly, true);
    assert.equal(res1.hasSelectInto, false);
    assert.equal(res1.hasSideEffectFunctions, false);

    const sqlWithFakeParam = "SELECT id FROM users WHERE description = 'Order :not_a_param created' -- comment :also_not_param";
    const placeholders = extractPlaceholders(sqlWithFakeParam);
    assert.deepEqual(placeholders, []);

    const sqlWithComment = "SELECT id, balance /* INTO old_table */ FROM accounts WHERE id = :id";
    const valRes = validateConsumptionSql(sqlWithComment, {
      dialect: "postgresql",
      params: [{ name: "id" }],
      fields: [{ name: "id" }, { name: "balance" }]
    });
    assert.equal(valRes.valid, true);
  });

  // 15. MCP: notifications/initialized -> 202 无响应体；无 token -> 401 + WWW-Authenticate
  test("T15: MCP protocol: notification returns HTTP 202 with no body; missing token returns 401 with WWW-Authenticate header", async () => {
    const server = createStudioServer({ ephemeral: true });
    const { url, close } = await server.listen(0);

    try {
      const resNoToken = await jsonFetch(`${url}/mcp`, {
        method: "POST",
        body: { jsonrpc: "2.0", method: "ping", id: 1 }
      });
      assert.equal(resNoToken.status, 401);
      assert.ok(resNoToken.headers.get("www-authenticate")?.includes("Bearer"));

      await server.store.consumers.create({ id: "mcp-app", name: "MCP Client" });
      const cred = await server.identity.issueConsumerCredential("mcp-app");

      const resNotification = await jsonFetch(`${url}/mcp`, {
        method: "POST",
        headers: { Authorization: `Bearer ${cred.rawSecret}` },
        body: { jsonrpc: "2.0", method: "notifications/initialized" }
      });
      assert.equal(resNotification.status, 202);
      assert.equal(resNotification.text, "");
    } finally {
      await close();
    }
  });

  // 16. 工作台服务器模式与团队隔离
  test("T16: Workbench server mode: author token login views team inbox and cannot see other team APIs", async () => {
    const server = createStudioServer({ ephemeral: true });
    const { url, close } = await server.listen(0);

    try {
      await server.store.accounts.create({
        id: "lead-alpha",
        name: "Alpha Lead",
        team: "alpha",
        roles: [ROLES.DEVELOPER_OWNER]
      });
      await server.store.accounts.create({
        id: "lead-beta",
        name: "Beta Lead",
        team: "beta",
        roles: [ROLES.DEVELOPER_OWNER]
      });

      const alphaToken = (await server.identity.issueAuthorToken({ accountId: "lead-alpha" })).token;
      const betaToken = (await server.identity.issueAuthorToken({ accountId: "lead-beta" })).token;

      await server.store.apis.upsert({
        id: "api-alpha",
        name: "Alpha Payments",
        ownerTeam: "alpha",
        owner: "lead-alpha"
      });
      await server.store.apis.upsert({
        id: "api-beta",
        name: "Beta Inventory",
        ownerTeam: "beta",
        owner: "lead-beta"
      });

      const candAlphaRes = await server.publication.propose({
        apiId: "api-alpha",
        definition: {
          api: {
            name: "Alpha Payments",
            description: "Alpha core payments",
            path: "/alpha/payments",
            method: "GET",
            dataSource: "pg-ds",
            owner: "alpha",
            limits: { timeoutMs: 3000, maxRows: 100 }
          },
          sql: "SELECT 100 AS amt",
          params: [],
          fields: [{ name: "amt", type: "INTEGER", permission: "Allowed", description: "Amt" }]
        },
        proposedBy: { id: "lead-alpha", roles: [ROLES.DEVELOPER_OWNER], team: "alpha" }
      });
      const candAlpha = candAlphaRes.candidate;

      const candBetaRes = await server.publication.propose({
        apiId: "api-beta",
        definition: {
          api: {
            name: "Beta Inventory",
            description: "Beta inventory api",
            path: "/beta/inventory",
            method: "GET",
            dataSource: "pg-ds",
            owner: "beta",
            limits: { timeoutMs: 3000, maxRows: 100 }
          },
          sql: "SELECT 200 AS stock",
          params: [],
          fields: [{ name: "stock", type: "INTEGER", permission: "Allowed", description: "Stock" }]
        },
        proposedBy: { id: "lead-beta", roles: [ROLES.DEVELOPER_OWNER], team: "beta" }
      });
      const candBeta = candBetaRes.candidate;

      // Alpha author views APIs -> only sees Alpha
      const resAlphaApis = await jsonFetch(`${url}/manage/apis`, {
        headers: { Authorization: `Bearer ${alphaToken}` }
      });
      assert.equal(resAlphaApis.status, 200);
      assert.ok(resAlphaApis.body.some((a) => a.id === candAlpha.apiId));
      assert.ok(!resAlphaApis.body.some((a) => a.id === candBeta.apiId));

      // Beta author views APIs -> only sees Beta
      const resBetaApis = await jsonFetch(`${url}/manage/apis`, {
        headers: { Authorization: `Bearer ${betaToken}` }
      });
      assert.equal(resBetaApis.status, 200);
      assert.ok(resBetaApis.body.some((a) => a.id === candBeta.apiId));
      assert.ok(!resBetaApis.body.some((a) => a.id === candAlpha.apiId));

      // Review inbox candidates: Alpha only sees Alpha's candidates
      const resAlphaCands = await jsonFetch(`${url}/manage/candidates`, {
        headers: { Authorization: `Bearer ${alphaToken}` }
      });
      assert.equal(resAlphaCands.status, 200);
      assert.ok(resAlphaCands.body.some((c) => c.id === candAlpha.id));
      assert.ok(!resAlphaCands.body.some((c) => c.id === candBeta.id));
    } finally {
      await close();
    }
  });
});

function serverModuleCreateIdentity(store) {
  const { createIdentityService } = require("../../src/server/identity");
  return createIdentityService(store);
}
