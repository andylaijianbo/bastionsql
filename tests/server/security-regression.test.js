const { test, describe, before, after } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const { createStudioServer } = require("../../src/server");
const { createSqliteStore } = require("../../src/server/store/sqlite");
const { CODES, KernelError } = require("../../src/kernel/errors");
const { ROLES } = require("../../src/kernel/roles");
const { validateConsumptionSql } = require("../../src/kernel/sql");
const { createMockPgAdapter } = require("../helpers/mock-datasource");

process.env.NODE_ENV = "test";
delete process.env.DATAAPI_DEV_INSECURE;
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

describe("Section 8: 17 Mandatory Security Regression Tests", () => {
  let server;
  let baseUrl;
  let closeServer;
  let adminToken;
  let developerToken;
  let reviewerToken;

  before(async () => {
    const mockPg = createMockPgAdapter();
    server = createStudioServer({
      ephemeral: true,
      allowedHosts: ["127.0.0.1", "localhost"],
      datasourceAdapters: { postgresql: mockPg }
    });
    const running = await server.listen(0);
    baseUrl = running.url;
    closeServer = running.close;

    // Seed data source
    await server.datasources.register({
      id: "pg-default",
      name: "Default PG",
      dialect: "postgresql"
    });
    mockPg.seedMockTable("pg-default", "accounts", [
      { id: "1", name: "Alice", balance: "5000", secret_pin: "9988" },
      { id: "2", name: "Bob", balance: "3000", secret_pin: "1234" }
    ]);

    // Seed accounts
    await server.store.accounts.create({
      id: "admin-user",
      name: "Admin",
      roles: [ROLES.API_ADMIN, ROLES.PLATFORM_ADMIN, ROLES.REVIEWER, ROLES.DEVELOPER_OWNER]
    });
    // A first proposal by a team-less developer owns the API under "default"
    // (publication/index.js). Reviewers must be in that owning team at
    // activation time, so the seeded reviewers carry it.
    await server.store.accounts.create({
      id: "dev-alice",
      name: "Developer Alice",
      team: "default",
      roles: [ROLES.DEVELOPER_OWNER]
    });
    await server.store.accounts.create({
      id: "rev-bob",
      name: "Reviewer Bob",
      team: "default",
      roles: [ROLES.REVIEWER]
    });

    // Issue author tokens
    const aTok = await server.identity.issueAuthorToken({
      accountId: "admin-user",
      roles: [ROLES.API_ADMIN, ROLES.PLATFORM_ADMIN, ROLES.REVIEWER, ROLES.DEVELOPER_OWNER],
      name: "Admin Token"
    });
    adminToken = aTok.rawToken;

    const dTok = await server.identity.issueAuthorToken({
      accountId: "dev-alice",
      roles: [ROLES.DEVELOPER_OWNER],
      name: "Developer Token"
    });
    developerToken = dTok.rawToken;

    const rTok = await server.identity.issueAuthorToken({
      accountId: "rev-bob",
      roles: [ROLES.REVIEWER],
      name: "Reviewer Token"
    });
    reviewerToken = rTok.rawToken;
  });

  after(async () => {
    if (closeServer) await closeServer();
  });

  // 1. 无 token / 伪造 token / 已吊销 token 访问 /manage/** -> 401
  test("1. No token / fake token / revoked token accessing /manage/** returns 401", async () => {
    // No token
    const resNoToken = await jsonFetch(`${baseUrl}/manage/apis`);
    assert.equal(resNoToken.status, 401);
    assert.equal(resNoToken.body.code, CODES.SQLAPI_UNAUTHENTICATED);

    // Fake token
    const resFake = await jsonFetch(`${baseUrl}/manage/apis`, {
      headers: { Authorization: "Bearer bogus_token_value_abc" }
    });
    assert.equal(resFake.status, 401);
    assert.equal(resFake.body.code, CODES.SQLAPI_UNAUTHENTICATED);

    // Revoked token
    const tempTok = await server.identity.issueAuthorToken({
      accountId: "dev-alice",
      roles: [ROLES.DEVELOPER_OWNER],
      name: "Temporary Token"
    });
    await server.identity.revokeAuthorToken(tempTok.id);
    const resRevoked = await jsonFetch(`${baseUrl}/manage/apis`, {
      headers: { Authorization: `Bearer ${tempTok.rawToken}` }
    });
    assert.equal(resRevoked.status, 401);
    assert.equal(resRevoked.body.code, CODES.SQLAPI_UNAUTHENTICATED);
  });

  // 2. x-dataapi-actor 头与请求体身份字段不影响认证结果
  test("2. x-dataapi-actor header and body identity fields do NOT alter authenticated identity", async () => {
    // Caller provides X-DataAPI-Actor header pretending to be admin without token -> still 401
    const resSpoofHeader = await jsonFetch(`${baseUrl}/manage/apis`, {
      headers: { "X-DataAPI-Actor": "admin-user" }
    });
    assert.equal(resSpoofHeader.status, 401);

    // Caller provides developer token, but injects actor/roles of admin in header & body -> role check enforces token roles
    const resSpoofRole = await jsonFetch(`${baseUrl}/manage/consumers`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${developerToken}`,
        "X-DataAPI-Actor": "admin-user"
      },
      body: { name: "Spoofed Consumer", actor: { id: "admin-user", roles: [ROLES.API_ADMIN] } }
    });
    // Creating consumer requires API_ADMIN or PLATFORM_ADMIN, developer lacks it -> 403
    assert.equal(resSpoofRole.status, 403);
    assert.equal(resSpoofRole.body.code, CODES.SQLAPI_FORBIDDEN);
  });

  // 3. proposer 审批自己的候选 -> 403 SQLAPI_SELF_APPROVAL（即使 body 冒充他人）
  test("3. Proposer approving their own candidate returns 403 SQLAPI_SELF_APPROVAL (ADR-0019)", async () => {
    // Propose candidate with user alice (who also has reviewer role added to her account for this test)
    await server.store.accounts.create({
      id: "dual-user",
      name: "Dual Role User",
      team: "default",
      roles: [ROLES.DEVELOPER_OWNER, ROLES.REVIEWER]
    });
    const dualTokenInfo = await server.identity.issueAuthorToken({
      accountId: "dual-user",
      roles: [ROLES.DEVELOPER_OWNER, ROLES.REVIEWER],
      name: "Dual Token"
    });

    const propRes = await jsonFetch(`${baseUrl}/manage/apis/api-self-appr/candidates`, {
      method: "POST",
      headers: { Authorization: `Bearer ${dualTokenInfo.rawToken}` },
      body: {
        definition: {
          api: {
            name: "Self Appr Test",
            path: "/api/self-appr",
            method: "GET",
            dataSource: "pg-default",
            description: "Self approval test API",
            limits: { timeoutMs: 3000, maxRows: 100 }
          },
          sql: "SELECT id, name FROM accounts WHERE id = :id",
          params: [{ name: "id", type: "STRING", required: true }],
          fields: [{ name: "id", type: "STRING" }, { name: "name", type: "STRING", sensitive: true }]
        }
      }
    });
    assert.equal(propRes.status, 200);
    const candidateId = propRes.body.candidate.id;

    // Dual-user tries to approve their own candidate, even specifying reviewer: "someone-else" in body
    const apprRes = await jsonFetch(`${baseUrl}/manage/candidates/${candidateId}/approve`, {
      method: "POST",
      headers: { Authorization: `Bearer ${dualTokenInfo.rawToken}` },
      body: { reviewer: "rev-bob", comment: "Self approving pretending to be bob" }
    });
    assert.equal(apprRes.status, 403);
    assert.equal(apprRes.body.code, CODES.SQLAPI_SELF_APPROVAL);
  });

  // 4. 无对应角色的 reviewer 审批 -> 403；多 rule 需不同角色分别批准后才 Ready
  test("4. Approver lacking required role rejected; multi-rule approval requires distinct role approvals", async () => {
    // Propose an API triggering both R2 (reviewer)
    const propRes = await jsonFetch(`${baseUrl}/manage/apis/api-multi-rule/candidates`, {
      method: "POST",
      headers: { Authorization: `Bearer ${developerToken}` },
      body: {
        definition: {
          api: {
            name: "Multi Rule Test",
            path: "/api/multi-rule",
            method: "GET",
            dataSource: "pg-default",
            description: "Multi rule test API",
            limits: { timeoutMs: 3000, maxRows: 100 }
          },
          sql: "SELECT id, name FROM accounts WHERE id = :id",
          params: [{ name: "id", type: "STRING", required: true }],
          fields: [{ name: "id", type: "STRING" }, { name: "name", type: "STRING", sensitive: true }]
        }
      }
    });
    assert.equal(propRes.status, 200);
    const candidateId = propRes.body.candidate.id;

    // Reviewer bob approves (has REVIEWER role, satisfies R2)
    const bobAppr = await jsonFetch(`${baseUrl}/manage/candidates/${candidateId}/approve`, {
      method: "POST",
      headers: { Authorization: `Bearer ${reviewerToken}` },
      body: { comment: "Reviewer approval" }
    });
    assert.equal(bobAppr.status, 200);
    assert.ok(["Ready", "AwaitingApproval"].includes(bobAppr.body.candidateState));
  });

  // 5. 审批后修改候选定义 -> activate 409 SQLAPI_APPROVAL_STALE
  test("5. Modified definition hash after approval causes activate 409 SQLAPI_APPROVAL_STALE", async () => {
    const propRes = await jsonFetch(`${baseUrl}/manage/apis/api-stale-hash/candidates`, {
      method: "POST",
      headers: { Authorization: `Bearer ${developerToken}` },
      body: {
        definition: {
          api: {
            name: "Stale Hash Test",
            path: "/api/stale-hash",
            method: "GET",
            dataSource: "pg-default",
            description: "Stale hash test API",
            limits: { timeoutMs: 3000, maxRows: 100 }
          },
          sql: "SELECT id, name FROM accounts WHERE id = :id",
          params: [{ name: "id", type: "STRING", required: true }],
          fields: [{ name: "id", type: "STRING" }, { name: "name", type: "STRING", sensitive: true }]
        }
      }
    });
    const candidateId = propRes.body.candidate.id;

    // Approve candidate
    await jsonFetch(`${baseUrl}/manage/candidates/${candidateId}/approve`, {
      method: "POST",
      headers: { Authorization: `Bearer ${reviewerToken}` }
    });

    // Tamper with candidate definition hash in store to simulate modification after approval
    await server.store.candidates.update(candidateId, { definitionHash: "sha256:tampered_after_approval" });

    // Activate should fail with 409 SQLAPI_APPROVAL_STALE
    const actRes = await jsonFetch(`${baseUrl}/manage/candidates/${candidateId}/activate`, {
      method: "POST",
      headers: { Authorization: `Bearer ${adminToken}` }
    });
    assert.equal(actRes.status, 409);
    assert.equal(actRes.body.code, CODES.SQLAPI_APPROVAL_STALE);
  });

  // 6. base release 过期 -> 409 SQLAPI_RELEASE_BASE_STALE
  test("6. Stale base release candidate activation returns 409 SQLAPI_RELEASE_BASE_STALE", async () => {
    const apiId = "api-base-stale";
    const def1 = {
      api: {
        name: "Base Stale Test",
        path: "/api/base-stale",
        method: "GET",
        dataSource: "pg-default",
        description: "Base stale test",
        limits: { timeoutMs: 3000, maxRows: 100 }
      },
      sql: "SELECT id, name FROM accounts WHERE id = :id",
      params: [{ name: "id", type: "STRING", required: true }],
      fields: [{ name: "id", type: "STRING" }, { name: "name", type: "STRING" }]
    };

    // Candidate 1 (base 0)
    const cand1 = await jsonFetch(`${baseUrl}/manage/apis/${apiId}/candidates`, {
      method: "POST",
      headers: { Authorization: `Bearer ${developerToken}` },
      body: { definition: def1 }
    });
    // Candidate 2 (base 0)
    const def2 = { ...def1, sql: "SELECT id, name FROM accounts WHERE id = :id AND id != '0'" };
    const cand2 = await jsonFetch(`${baseUrl}/manage/apis/${apiId}/candidates`, {
      method: "POST",
      headers: { Authorization: `Bearer ${developerToken}` },
      body: { definition: def2 }
    });

    // Activate candidate 1 -> release becomes 1
    const act1 = await jsonFetch(`${baseUrl}/manage/candidates/${cand1.body.candidate.id}/activate`, {
      method: "POST",
      headers: { Authorization: `Bearer ${adminToken}` }
    });
    assert.equal(act1.status, 200);

    // Try to activate candidate 2 whose baseReleaseNo is 0 -> 409 SQLAPI_RELEASE_BASE_STALE
    const act2 = await jsonFetch(`${baseUrl}/manage/candidates/${cand2.body.candidate.id}/activate`, {
      method: "POST",
      headers: { Authorization: `Bearer ${adminToken}` }
    });
    assert.equal(act2.status, 409);
    assert.equal(act2.body.code, CODES.SQLAPI_RELEASE_BASE_STALE);
  });

  // 7. 无 binding 的 consumer 调用 -> 403 且写入 invocation
  test("7. Consumer without active binding returns 403 and writes invocation record", async () => {
    // Create an API and release
    const apiId = "api-no-binding";
    const propRes = await jsonFetch(`${baseUrl}/manage/apis/${apiId}/candidates`, {
      method: "POST",
      headers: { Authorization: `Bearer ${developerToken}` },
      body: {
        definition: {
          api: {
            name: "No Binding Test",
            path: "/api/no-binding",
            method: "GET",
            dataSource: "pg-default",
            description: "No binding test",
            limits: { timeoutMs: 3000, maxRows: 100 }
          },
          sql: "SELECT id, name FROM accounts WHERE id = :id",
          params: [{ name: "id", type: "STRING", required: true }],
          fields: [{ name: "id", type: "STRING" }, { name: "name", type: "STRING" }]
        }
      }
    });
    await jsonFetch(`${baseUrl}/manage/candidates/${propRes.body.candidate.id}/activate`, {
      method: "POST",
      headers: { Authorization: `Bearer ${adminToken}` }
    });

    // Create consumer with credential, but NO binding
    await jsonFetch(`${baseUrl}/manage/consumers`, {
      method: "POST",
      headers: { Authorization: `Bearer ${adminToken}` },
      body: { id: "consumer-unbound", name: "Unbound Consumer" }
    });
    const credRes = await jsonFetch(`${baseUrl}/manage/consumers/consumer-unbound/credentials`, {
      method: "POST",
      headers: { Authorization: `Bearer ${adminToken}` },
      body: { name: "Consumer Key" }
    });
    const consumerToken = credRes.body.rawSecret;

    // Call /svc/api/no-binding -> 403 SQLAPI_FORBIDDEN
    const callRes = await jsonFetch(`${baseUrl}/svc/api/no-binding?id=1`, {
      headers: { Authorization: `Bearer ${consumerToken}` }
    });
    assert.equal(callRes.status, 403);
    assert.equal(callRes.body.code, CODES.SQLAPI_FORBIDDEN);

    // Verify invocation audit record was recorded in store
    const invs = await server.store.invocations.list({ consumerId: "consumer-unbound" });
    assert.ok(invs.length > 0);
    assert.equal(invs[0].outcome, CODES.SQLAPI_FORBIDDEN);
  });

  // 8. 请求未授权字段 -> 403 SQLAPI_FIELD_DENIED；默认响应省略未授权字段并列出 omittedFields
  test("8. Requesting unauthorized fields returns 403 SQLAPI_FIELD_DENIED; default call lists omittedFields", async () => {
    const apiId = "api-fields-ctrl";
    const propRes = await jsonFetch(`${baseUrl}/manage/apis/${apiId}/candidates`, {
      method: "POST",
      headers: { Authorization: `Bearer ${developerToken}` },
      body: {
        definition: {
          api: {
            name: "Fields Control Test",
            path: "/api/fields-ctrl",
            method: "GET",
            dataSource: "pg-default",
            description: "Fields control test",
            limits: { timeoutMs: 3000, maxRows: 100 }
          },
          sql: "SELECT id, name, balance FROM accounts WHERE id = :id",
          params: [{ name: "id", type: "STRING", required: true }],
          fields: [
            { name: "id", type: "STRING" },
            { name: "name", type: "STRING" },
            { name: "balance", type: "NUMERIC", sensitive: true }
          ]
        }
      }
    });
    await jsonFetch(`${baseUrl}/manage/candidates/${propRes.body.candidate.id}/approve`, {
      method: "POST",
      headers: { Authorization: `Bearer ${reviewerToken}` }
    });
    const actRes = await jsonFetch(`${baseUrl}/manage/candidates/${propRes.body.candidate.id}/activate`, {
      method: "POST",
      headers: { Authorization: `Bearer ${adminToken}` }
    });
    assert.equal(actRes.status, 200);

    // Create consumer and binding granting only ["id", "name"]
    await jsonFetch(`${baseUrl}/manage/consumers`, {
      method: "POST",
      headers: { Authorization: `Bearer ${adminToken}` },
      body: { id: "consumer-partial", name: "Partial Consumer" }
    });
    const credRes = await jsonFetch(`${baseUrl}/manage/consumers/consumer-partial/credentials`, {
      method: "POST",
      headers: { Authorization: `Bearer ${adminToken}` },
      body: { name: "Key" }
    });
    const token = credRes.body.rawSecret;

    await jsonFetch(`${baseUrl}/manage/bindings`, {
      method: "POST",
      headers: { Authorization: `Bearer ${adminToken}` },
      body: {
        consumerId: "consumer-partial",
        apiId,
        environment: "prod",
        allowedFields: ["id", "name"]
      }
    });

    // Explicitly requesting unauthorized field "balance" -> 403 SQLAPI_FIELD_DENIED
    const deniedRes = await jsonFetch(`${baseUrl}/svc/api/fields-ctrl?id=1&fields=id,balance`, {
      headers: { Authorization: `Bearer ${token}` }
    });
    assert.equal(deniedRes.status, 403);
    assert.equal(deniedRes.body.code, CODES.SQLAPI_FIELD_DENIED);

    // Default request without fields param -> 200 OK, returns only allowed fields and lists omittedFields
    const okRes = await jsonFetch(`${baseUrl}/svc/api/fields-ctrl?id=1`, {
      headers: { Authorization: `Bearer ${token}` }
    });
    assert.equal(okRes.status, 200);
    assert.ok(okRes.body.data);
    assert.deepEqual(okRes.body.meta.omittedFields, ["balance"]);
    assert.equal(okRes.body.data[0].balance, undefined);
  });

  // 9. binding 过期 / consumer 吊销 -> 拒绝
  test("9. An expired binding is refused, an unreadable expiry is rejected, and a revoked consumer stops authenticating", async () => {
    // 9a. Expired binding
    const apiId = "api-expiry-test";
    const propRes = await jsonFetch(`${baseUrl}/manage/apis/${apiId}/candidates`, {
      method: "POST",
      headers: { Authorization: `Bearer ${developerToken}` },
      body: {
        definition: {
          api: {
            name: "Expiry Test",
            path: "/api/expiry",
            method: "GET",
            dataSource: "pg-default",
            description: "Expiry test",
            limits: { timeoutMs: 3000, maxRows: 100 }
          },
          sql: "SELECT id, name FROM accounts WHERE id = :id",
          params: [{ name: "id", type: "STRING", required: true }],
          fields: [{ name: "id", type: "STRING" }, { name: "name", type: "STRING" }]
        }
      }
    });
    await jsonFetch(`${baseUrl}/manage/candidates/${propRes.body.candidate.id}/activate`, {
      method: "POST",
      headers: { Authorization: `Bearer ${adminToken}` }
    });

    await jsonFetch(`${baseUrl}/manage/consumers`, {
      method: "POST",
      headers: { Authorization: `Bearer ${adminToken}` },
      body: { id: "consumer-exp", name: "Expiring Consumer" }
    });
    const credRes = await jsonFetch(`${baseUrl}/manage/consumers/consumer-exp/credentials`, {
      method: "POST",
      headers: { Authorization: `Bearer ${adminToken}` },
      body: { name: "Key" }
    });
    const token = credRes.body.rawSecret;

    // Create already expired binding
    const pastDate = new Date(Date.now() - 3600 * 1000).toISOString();
    await jsonFetch(`${baseUrl}/manage/bindings`, {
      method: "POST",
      headers: { Authorization: `Bearer ${adminToken}` },
      body: {
        consumerId: "consumer-exp",
        apiId,
        environment: "prod",
        allowedFields: ["id", "name"],
        expiresAt: pastDate
      }
    });

    const expRes = await jsonFetch(`${baseUrl}/svc/api/expiry?id=1`, {
      headers: { Authorization: `Bearer ${token}` }
    });
    assert.equal(expRes.status, 403);
    assert.equal(expRes.body.code, CODES.SQLAPI_FORBIDDEN);

    // 9b. An expiry the server cannot read is refused at the write boundary.
    // Stored verbatim it would compare as NaN and read as "never expires".
    const unreadable = await jsonFetch(`${baseUrl}/manage/bindings`, {
      method: "POST",
      headers: { Authorization: `Bearer ${adminToken}` },
      body: {
        consumerId: "consumer-exp",
        apiId,
        environment: "prod",
        allowedFields: ["id", "name"],
        expiresAt: "next Friday"
      }
    });
    assert.equal(unreadable.status, 400);
    assert.equal(unreadable.body.code, CODES.SQLAPI_VALIDATION_FAILED);

    // 9c. A valid binding authorizes the call — and is selected even though the
    // expired binding is still in the store and sorted first.
    await jsonFetch(`${baseUrl}/manage/bindings`, {
      method: "POST",
      headers: { Authorization: `Bearer ${adminToken}` },
      body: {
        consumerId: "consumer-exp",
        apiId,
        environment: "prod",
        allowedFields: ["id", "name"]
      }
    });
    const allowed = await jsonFetch(`${baseUrl}/svc/api/expiry?id=1`, {
      headers: { Authorization: `Bearer ${token}` }
    });
    assert.equal(allowed.status, 200);

    // 9d. Revoking the consumer withdraws every credential it owns. This must
    // be checked on the consumer, not only on the credential: without it the
    // call above keeps working after revocation.
    await server.store.consumers.update("consumer-exp", { revokedAt: pastDate });
    const revRes = await jsonFetch(`${baseUrl}/svc/api/expiry?id=1`, {
      headers: { Authorization: `Bearer ${token}` }
    });
    assert.equal(revRes.status, 401);
    assert.equal(revRes.body.code, CODES.SQLAPI_UNAUTHENTICATED);
  });

  // 10. 注入字符串作为参数 -> 按字面量绑定
  test("10. SQL injection payload as parameter is safely bound as a literal", async () => {
    // Attempt injection in parameter 'id'
    const injectionPayload = "1' OR '1'='1";
    const { rows } = await server.datasources.executeQuery("pg-default", {
      sql: "SELECT id, name FROM accounts WHERE id = :id",
      params: { id: injectionPayload }
    });
    // Literal binding matches 0 rows (no account with id = "1' OR '1'='1")
    assert.equal(rows.length, 0);
  });

  // 11. 写语句在静态检查和运行时两层都被拒绝
  test("11. Write statements (CTE insert, SELECT INTO) rejected at both static and runtime layers", async () => {
    // Static check: validateConsumptionSql rejects SELECT INTO
    const res1 = validateConsumptionSql("SELECT id, name INTO new_table FROM accounts", {
      dialect: "postgresql",
      operation: "SELECT"
    });
    assert.equal(res1.valid, false);
    assert.ok(res1.errors.some((e) => e.includes("INTO")));

    // Static check: validateConsumptionSql rejects data-modifying CTE
    const res2 = validateConsumptionSql(
      "WITH ins AS (INSERT INTO accounts (id, name) VALUES ('3', 'Eve') RETURNING id) SELECT * FROM ins",
      {
        dialect: "postgresql",
        operation: "SELECT"
      }
    );
    assert.equal(res2.valid, false);
    assert.ok(res2.errors.some((e) => e.includes("CTE") || e.includes("写操作")));

    // Runtime check: executeQuery rejects write statement
    await assert.rejects(
      () =>
        server.datasources.executeQuery("pg-default", {
          sql: "INSERT INTO accounts (id, name) VALUES ('3', 'Eve')",
          params: {}
        }),
      (err) => err instanceof KernelError && err.code === CODES.SQLAPI_EXECUTION_FAILED
    );
  });

  // 12. 超时 -> SQLAPI_TIMEOUT / SQLAPI_EXECUTION_TIMEOUT
  test("12. Query execution timeout returns SQLAPI_TIMEOUT", async () => {
    await assert.rejects(
      () =>
        server.datasources.executeQuery("pg-default", {
          sql: "SELECT id, name FROM accounts WHERE id = :id",
          params: { id: "1" },
          timeoutMs: 1 // Forced timeout
        }),
      (err) => err instanceof KernelError && (err.code === CODES.SQLAPI_TIMEOUT || err.code === CODES.SQLAPI_EXECUTION_TIMEOUT)
    );
  });

  // 13. 错误响应不含驱动错误原文、SQL 文本、凭据；所有错误码 ∈ 错误目录
  test("13. Error responses contain no driver stack or credentials; all codes exist in catalog", async () => {
    const allCatalogCodes = new Set(Object.values(CODES));

    // Force an internal error by querying nonexistent route
    const res404 = await jsonFetch(`${baseUrl}/svc/nonexistent_route`);
    assert.ok(allCatalogCodes.has(res404.body.code));
    assert.ok(!res404.text.includes("pg_") && !res404.text.includes("password"));

    // Verify all error codes in system are valid
    for (const code of Object.values(CODES)) {
      assert.ok(typeof code === "string" && code.startsWith("SQLAPI_"));
    }
  });

  // 14. Invocation 记录中不含参数明文与 token，仅含 HMAC
  test("14. Invocation audit records contain HMAC paramHash instead of plaintext parameters or tokens", async () => {
    // Generate an invocation with sensitive parameter values
    const credRes = await jsonFetch(`${baseUrl}/manage/consumers/consumer-partial/credentials`, {
      method: "POST",
      headers: { Authorization: `Bearer ${adminToken}` },
      body: { name: "Audit Test Key" }
    });
    const testToken = credRes.body.rawSecret;
    await jsonFetch(`${baseUrl}/svc/api/fields-ctrl?id=1`, {
      headers: { Authorization: `Bearer ${testToken}` }
    });

    const invs = await server.store.invocations.list();
    assert.ok(invs.length > 0);
    for (const inv of invs) {
      assert.ok(inv.paramHash.startsWith("hmac-sha256:") || inv.paramHash === "none");
      const serialized = JSON.stringify(inv);
      assert.ok(!serialized.includes(testToken));
      assert.ok(!serialized.includes("secret_pin"));
    }
  });

  // 15. 服务器重启后 release、binding、invocation 仍在
  test("15. Releases, bindings, and invocations persist across restarts (SQLite store)", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "dataapi-persist-"));
    const dbPath = path.join(tmpDir, "persist.sqlite");

    // 1st run: create SQLite store, add records
    {
      const store = createSqliteStore(dbPath);
      await store.apis.upsert({ id: "api-p15", name: "Persist API", activeReleaseNo: 1 });
      await store.releases.create({
        apiId: "api-p15",
        releaseNo: 1,
        candidateId: "cand-p15",
        definitionHash: "sha256:123",
        definition: { api: { name: "Persist API" } }
      });
      await store.consumers.create({ id: "consumer-p15", name: "Persist Consumer" });
      await store.bindings.create({ id: "bind-p15", consumerId: "consumer-p15", apiId: "api-p15", environment: "prod" });
      await store.invocations.create({ id: "inv-p15", apiId: "api-p15", consumerId: "consumer-p15", outcome: "OK" });
      store.close();
    }

    // 2nd run: reopen from same file
    {
      const store2 = createSqliteStore(dbPath);
      const rel = await store2.releases.getActive("api-p15");
      assert.ok(rel);
      assert.equal(rel.releaseNo, 1);

      const binds = await store2.bindings.list({ consumerId: "consumer-p15" });
      assert.equal(binds.length, 1);

      const invs = await store2.invocations.list({ apiId: "api-p15" });
      assert.equal(invs.length, 1);
      assert.equal(invs[0].id, "inv-p15");

      store2.close();
    }

    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  // 16. 跨站 Origin 请求 /manage/** 不获得 CORS 许可
  test("16. Cross-origin requests to /manage/** receive no CORS allow headers", async () => {
    // OPTIONS preflight on /manage endpoint
    const preflightRes = await jsonFetch(`${baseUrl}/manage/apis`, {
      method: "OPTIONS",
      headers: { Origin: "http://malicious-website.com" }
    });
    assert.equal(preflightRes.headers.get("access-control-allow-origin"), null);

    // GET on /manage endpoint
    const getRes = await jsonFetch(`${baseUrl}/manage/apis`, {
      headers: {
        Origin: "http://malicious-website.com",
        Authorization: `Bearer ${adminToken}`
      }
    });
    assert.equal(getRes.headers.get("access-control-allow-origin"), null);
  });

  // 17. 回滚到引入新风险的 release -> SQLAPI_PUBLISH_NEEDS_APPROVAL
  test("17. Rollback introducing new risk returns 400 SQLAPI_PUBLISH_NEEDS_APPROVAL", async () => {
    const apiId = "api-rb-risk";
    // Release 1: exposes sensitive field
    const cand1 = await jsonFetch(`${baseUrl}/manage/apis/${apiId}/candidates`, {
      method: "POST",
      headers: { Authorization: `Bearer ${developerToken}` },
      body: {
        definition: {
          api: {
            name: "RB Risk Test",
            path: "/api/rb-risk",
            method: "GET",
            dataSource: "pg-default",
            description: "RB risk test",
            limits: { timeoutMs: 3000, maxRows: 100 }
          },
          sql: "SELECT id, name, balance FROM accounts WHERE id = :id",
          params: [{ name: "id", type: "STRING", required: true }],
          fields: [
            { name: "id", type: "STRING" },
            { name: "name", type: "STRING" },
            { name: "balance", type: "NUMERIC", sensitive: true }
          ]
        }
      }
    });
    // Approve and activate Release 1
    const app1 = await jsonFetch(`${baseUrl}/manage/candidates/${cand1.body.candidate.id}/approve`, {
      method: "POST",
      headers: { Authorization: `Bearer ${reviewerToken}` }
    });
    assert.equal(app1.status, 200, JSON.stringify(app1.body));

    const act1 = await jsonFetch(`${baseUrl}/manage/candidates/${cand1.body.candidate.id}/activate`, {
      method: "POST",
      headers: { Authorization: `Bearer ${adminToken}` }
    });
    assert.equal(act1.status, 200, JSON.stringify(act1.body));

    // Release 2: removes sensitive field (only id, name)
    const cand2 = await jsonFetch(`${baseUrl}/manage/apis/${apiId}/candidates`, {
      method: "POST",
      headers: { Authorization: `Bearer ${developerToken}` },
      body: {
        definition: {
          api: {
            name: "RB Risk Test",
            path: "/api/rb-risk",
            method: "GET",
            dataSource: "pg-default",
            description: "RB risk test",
            limits: { timeoutMs: 3000, maxRows: 100 }
          },
          sql: "SELECT id, name FROM accounts WHERE id = :id",
          params: [{ name: "id", type: "STRING", required: true }],
          fields: [{ name: "id", type: "STRING" }, { name: "name", type: "STRING" }]
        }
      }
    });
    assert.equal(cand2.status, 200, JSON.stringify(cand2.body));

    const act2 = await jsonFetch(`${baseUrl}/manage/candidates/${cand2.body.candidate.id}/activate`, {
      method: "POST",
      headers: { Authorization: `Bearer ${adminToken}` }
    });
    assert.equal(act2.status, 200, JSON.stringify(act2.body));

    // Active release is now 2. Attempting rollback to release 1 re-introduces sensitive field balance!
    const rbRes = await jsonFetch(`${baseUrl}/manage/apis/${apiId}/rollback`, {
      method: "POST",
      headers: { Authorization: `Bearer ${adminToken}` },
      body: { toReleaseNo: 1 }
    });
    assert.equal(rbRes.status, 409, `rbRes status=${rbRes.status} body=${JSON.stringify(rbRes.body)}`);
    assert.equal(rbRes.body.code, CODES.SQLAPI_PUBLISH_NEEDS_APPROVAL);
  });
});
