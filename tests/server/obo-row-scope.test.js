"use strict";

process.env.NODE_ENV = "test";
process.env.DATAAPI_SECRET_KEY = "test_secret_key_strictly_32_bytes_value";
process.env.DATAAPI_PARAM_HASH_KEY = "test_param_hash_key_strictly_32_bytes";

const { test } = require("node:test");
const assert = require("node:assert/strict");

const { createStudioServer } = require("../../src/server");
const { resolveOboContext } = require("../../src/data-plane/guardrails");
const { compileCapabilityIR } = require("../../src/core/contract");
const { CODES, KernelError } = require("../../src/kernel/errors");
const { ROLES } = require("../../src/kernel/roles");
const { createMockPgAdapter } = require("../helpers/mock-datasource");

test("OBO unit: resolves __actor_department and __actor_region while preserving anti-spoofing", () => {
  assert.throws(
    () =>
      resolveOboContext({
        delegatedUser: { id: "u1", department: "sales", region: "apac" },
        callerParams: { __actor_region: "emea" },
        declaredParams: [{ name: "__actor_region", source: "system", required: true }]
      }),
    (err) => err instanceof KernelError && err.code === CODES.SQLAPI_PARAM_INVALID
  );

  const resolved = resolveOboContext({
    delegatedUser: { id: "u1", team: "revenue", department: "sales-east", region: "apac", allowedFields: ["id", "amount"] },
    callerParams: { status: "paid" },
    declaredParams: [
      { name: "__actor_id", source: "system", required: true },
      { name: "__actor_department", source: "system", required: true },
      { name: "__actor_region", source: "system", required: true },
      { name: "status", source: "query", required: false }
    ],
    bindingAllowedFields: ["id", "amount", "margin"]
  });

  assert.equal(resolved.actorId, "u1");
  assert.equal(resolved.actorDepartment, "sales-east");
  assert.equal(resolved.actorRegion, "apac");
  assert.deepEqual(resolved.params, {
    status: "paid",
    __actor_id: "u1",
    __actor_department: "sales-east",
    __actor_region: "apac"
  });
  assert.deepEqual(resolved.effectiveAllowedFields, ["id", "amount"]);
});

test("OBO compiler: hides source:'system' parameters from caller-facing IR and MCP schemas", () => {
  const ir = compileCapabilityIR("scoped-deals", {
    releaseNo: 1,
    definition: {
      api: {
        name: "Scoped Deals",
        description: "Deals scoped to employee region",
        operation: "SELECT",
        method: "GET",
        path: "/deals",
        dataSource: "pg-main",
        limits: { timeoutMs: 3000, maxRows: 100 }
      },
      sql: "SELECT id, region, amount FROM deals WHERE region = :__actor_region",
      params: [
        { name: "__actor_region", type: "STRING", source: "system", required: true },
        { name: "stage", type: "STRING", source: "query", required: false }
      ],
      fields: [
        { name: "id", type: "TEXT", permission: "Allowed" },
        { name: "region", type: "TEXT", permission: "Allowed" },
        { name: "amount", type: "INTEGER", permission: "Allowed" }
      ]
    }
  });
  assert.deepEqual(ir.params.map((p) => p.name), ["stage"]);
});

test("OBO E2E across HTTP (/svc) and MCP (/mcp): same AI consumer enforces employee department/region scope and field narrowing", async () => {
  const mockPg = createMockPgAdapter();
  const server = createStudioServer({
    ephemeral: true,
    allowedHosts: ["127.0.0.1", "localhost"],
    datasourceAdapters: { postgresql: mockPg },
    config: {
      session: {
        secure: false,
        allowInsecureLoopback: true,
        devLoopbackHosts: ["127.0.0.1", "localhost"]
      }
    }
  });
  const listen = await server.listen(0, "127.0.0.1");

  try {
    await server.datasources.register({ id: "pg-main", name: "Main" });
    mockPg.seedMockTable("pg-main", "deals", [
      { id: "d-apac-1", department: "sales-east", region: "apac", account_name: "Tokyo Corp", margin: 22 },
      { id: "d-emea-1", department: "sales-west", region: "emea", account_name: "Berlin GmbH", margin: 31 },
      { id: "d-apac-2", department: "sales-west", region: "apac", account_name: "Sydney Pty", margin: 18 }
    ]);

    const admin = await server.identity.bootstrapAdmin({ id: "root-admin", name: "Root Admin" });
    const adminActor = { id: "root-admin", roles: [ROLES.PLATFORM_ADMIN], team: "platform" };

    // Create two employees with verified enterprise sessions and distinct server-side scopes via HTTP manage API
    await server.identity.createAccount({
      id: "emp-east",
      name: "East Employee",
      roles: [ROLES.DEVELOPER_OWNER],
      team: "sales-east",
      department: "sales-east",
      region: "apac",
      allowedFields: ["id", "department", "region", "account_name"] // narrows out margin
    });
    const putScopeRes = await fetch(`${listen.url}/manage/accounts/emp-east/scope`, {
      method: "GET",
      headers: { Authorization: `Bearer ${admin.rawToken}` }
    });
    assert.equal(putScopeRes.status, 200);
    const scopeBody = await putScopeRes.json();
    assert.equal(scopeBody.department, "sales-east");
    assert.equal(scopeBody.region, "apac");
    assert.deepEqual(scopeBody.allowedFields, ["id", "department", "region", "account_name"]);

    await server.identity.createAccount({
      id: "emp-west",
      name: "West Employee",
      roles: [ROLES.DEVELOPER_OWNER],
      team: "sales-west"
    });
    const setWestScopeRes = await fetch(`${listen.url}/manage/accounts/emp-west/scope`, {
      method: "PUT",
      headers: { Authorization: `Bearer ${admin.rawToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({ department: "sales-west", region: "emea" })
    });
    assert.equal(setWestScopeRes.status, 200);

    // Account with no region configured (to test fail-closed missing scope)
    await server.identity.createAccount({
      id: "emp-noscope",
      name: "No Scope Employee",
      roles: [ROLES.DEVELOPER_OWNER],
      team: "sales-east"
    });

    // Issue real enterprise session tokens via server.auth.sessionManager
    const eastSess = await server.auth.sessionManager.issue({ accountId: "emp-east" });
    const westSess = await server.auth.sessionManager.issue({ accountId: "emp-west" });
    const noScopeSess = await server.auth.sessionManager.issue({ accountId: "emp-noscope" });

    // Publish 2 APIs:
    // A) Declarative rowScope ({ departmentColumn, regionColumn })
    const propDecl = await server.publication.propose({
      apiId: "deals-declarative",
      definition: {
        api: {
          name: "Deals Declarative",
          description: "Declarative rowScope deals API",
          operation: "SELECT",
          method: "GET",
          path: "/deals/declarative",
          dataSource: "pg-main",
          agentic: {
            oboEnabled: true,
            rowScope: { departmentColumn: "department", regionColumn: "region" }
          },
          limits: { timeoutMs: 3000, maxRows: 50 }
        },
        sql: "SELECT id, department, region, account_name, margin FROM deals",
        params: [],
        fields: [
          { name: "id", type: "TEXT", permission: "Allowed" },
          { name: "department", type: "TEXT", permission: "Allowed" },
          { name: "region", type: "TEXT", permission: "Allowed" },
          { name: "account_name", type: "TEXT", permission: "Allowed" },
          { name: "margin", type: "INTEGER", permission: "Allowed" }
        ]
      },
      proposedBy: adminActor
    });
    await server.publication.activate({ candidateId: propDecl.candidate.id, actor: adminActor });

    // B) Explicit SQL system param (:__actor_region)
    const propExplicit = await server.publication.propose({
      apiId: "deals-explicit",
      definition: {
        api: {
          name: "Deals Explicit",
          description: "Explicit system param deals API",
          operation: "SELECT",
          method: "GET",
          path: "/deals/explicit",
          dataSource: "pg-main",
          limits: { timeoutMs: 3000, maxRows: 50 }
        },
        sql: "SELECT id, region, account_name FROM deals WHERE region = :__actor_region",
        params: [{ name: "__actor_region", type: "STRING", source: "system", required: true }],
        fields: [
          { name: "id", type: "TEXT", permission: "Allowed" },
          { name: "region", type: "TEXT", permission: "Allowed" },
          { name: "account_name", type: "TEXT", permission: "Allowed" }
        ]
      },
      proposedBy: adminActor
    });
    await server.publication.activate({ candidateId: propExplicit.candidate.id, actor: adminActor });

    // Shared AI Assistant consumer bound to both APIs
    const aiConsumer = await server.identity.createConsumer({ id: "ai-assistant", name: "Enterprise AI", kind: "agent", team: "platform" });
    const aiCred = await server.identity.issueConsumerCredential(aiConsumer.id);
    await server.store.bindings.create({
      consumerId: aiConsumer.id,
      apiId: "deals-declarative",
      environment: "prod",
      allowedFields: ["id", "department", "region", "account_name", "margin"],
      rateLimitPerMin: 100
    });
    await server.store.bindings.create({
      consumerId: aiConsumer.id,
      apiId: "deals-explicit",
      environment: "prod",
      allowedFields: ["id", "region", "account_name"],
      rateLimitPerMin: 100
    });

    // 1. Missing X-Delegated-User-Token fails closed (401 SQLAPI_UNAUTHENTICATED) on both HTTP and MCP
    const unauthHttp = await fetch(`${listen.url}/svc/deals/declarative`, {
      headers: { Authorization: `Bearer ${aiCred.rawSecret}` }
    });
    assert.equal(unauthHttp.status, 401);
    assert.equal((await unauthHttp.json()).code, CODES.SQLAPI_UNAUTHENTICATED);

    const mcpCall = async (toolName, args = {}, userToken = null, extraHeaders = {}) => {
      const res = await fetch(`${listen.url}/mcp`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${aiCred.rawSecret}`,
          "Content-Type": "application/json",
          ...(userToken !== null ? { "X-Delegated-User-Token": userToken } : {}),
          ...extraHeaders
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: toolName, arguments: args }
        })
      });
      return { status: res.status, body: await res.json() };
    };

    const unauthMcp = await mcpCall("deals_declarative");
    assert.equal(unauthMcp.status, 200);
    assert.equal(unauthMcp.body.result.isError, true);
    assert.equal(unauthMcp.body.result.error.code, CODES.SQLAPI_UNAUTHENTICATED);

    // 2. Spoofed or invalid delegated user token fails closed immediately (401)
    const bogusHttp = await fetch(`${listen.url}/svc/deals/declarative`, {
      headers: { Authorization: `Bearer ${aiCred.rawSecret}`, "X-Delegated-User-Token": "forged-token" }
    });
    assert.equal(bogusHttp.status, 401);

    const bogusMcp = await mcpCall("deals_declarative", {}, "forged-token");
    assert.equal(bogusMcp.status, 401);
    assert.equal(bogusMcp.body.code, CODES.SQLAPI_UNAUTHENTICATED);

    // 3. Employee without required region fails closed (403 SQLAPI_FORBIDDEN)
    const noScopeHttp = await fetch(`${listen.url}/svc/deals/declarative`, {
      headers: { Authorization: `Bearer ${aiCred.rawSecret}`, "X-Delegated-User-Token": noScopeSess.token }
    });
    assert.equal(noScopeHttp.status, 403);
    assert.equal((await noScopeHttp.json()).code, CODES.SQLAPI_FORBIDDEN);

    const noScopeMcp = await mcpCall("deals_explicit", {}, noScopeSess.token);
    assert.equal(noScopeMcp.body.result.isError, true);
    assert.equal(noScopeMcp.body.result.error.code, CODES.SQLAPI_FORBIDDEN);

    // 4. Caller trying to spoof __actor_region in HTTP query or MCP args fails with SQLAPI_PARAM_INVALID
    const spoofHttp = await fetch(`${listen.url}/svc/deals/explicit?__actor_region=emea`, {
      headers: { Authorization: `Bearer ${aiCred.rawSecret}`, "X-Delegated-User-Token": eastSess.token }
    });
    assert.equal(spoofHttp.status, 400);
    assert.equal((await spoofHttp.json()).code, CODES.SQLAPI_PARAM_INVALID);

    const spoofMcp = await mcpCall("deals_explicit", { __actor_region: "emea" }, eastSess.token);
    assert.equal(spoofMcp.body.result.isError, true);
    assert.equal(spoofMcp.body.result.error.code, CODES.SQLAPI_PARAM_INVALID);

    // 5. Same AI assistant serves Employee East -> sees ONLY d-apac-1 AND margin is narrowed out by allowedFields!
    const eastHttp = await fetch(`${listen.url}/svc/deals/declarative`, {
      headers: { Authorization: `Bearer ${aiCred.rawSecret}`, "X-Delegated-User-Token": eastSess.token }
    });
    assert.equal(eastHttp.status, 200);
    const eastHttpBody = await eastHttp.json();
    assert.deepEqual(eastHttpBody.data.map((r) => r.id), ["d-apac-1"]);
    assert.equal("margin" in eastHttpBody.data[0], false, "account scope allowedFields narrows out margin");

    const eastMcp = await mcpCall("deals_declarative", {}, eastSess.token);
    assert.equal(eastMcp.body.result.isError, false);
    assert.deepEqual(eastMcp.body.result.structuredContent.data.map((r) => r.id), ["d-apac-1"]);
    assert.equal("margin" in eastMcp.body.result.structuredContent.data[0], false);

    // 6. Same AI assistant serves Employee West -> sees ONLY d-emea-1 (with margin allowed!)
    const westHttp = await fetch(`${listen.url}/svc/deals/declarative`, {
      headers: { Authorization: `Bearer ${aiCred.rawSecret}`, "X-Delegated-User-Token": westSess.token }
    });
    assert.equal(westHttp.status, 200);
    const westHttpBody = await westHttp.json();
    assert.deepEqual(westHttpBody.data.map((r) => r.id), ["d-emea-1"]);
    assert.equal(westHttpBody.data[0].margin, 31);

    const westMcpExplicit = await mcpCall("dataapi_invoke_api", { apiId: "deals-explicit" }, westSess.token);
    assert.equal(westMcpExplicit.body.result.isError, false);
    assert.deepEqual(westMcpExplicit.body.result.structuredContent.data.map((r) => r.id), ["d-emea-1"]);

    // 7. MCP tools/list never exposes __actor_region in inputSchema
    const listRes = await fetch(`${listen.url}/mcp`, {
      method: "POST",
      headers: { Authorization: `Bearer ${aiCred.rawSecret}`, "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} })
    });
    const listBody = await listRes.json();
    const explicitTool = listBody.result.tools.find((t) => t.name === "deals_explicit");
    assert.ok(explicitTool);
    assert.equal(Object.prototype.hasOwnProperty.call(explicitTool.inputSchema.properties || {}, "__actor_region"), false);

    // 8. Revoked user session or disabled account immediately blocks subsequent calls
    await server.auth.sessionManager.revoke({ token: eastSess.token });
    const revokedHttp = await fetch(`${listen.url}/svc/deals/declarative`, {
      headers: { Authorization: `Bearer ${aiCred.rawSecret}`, "X-Delegated-User-Token": eastSess.token }
    });
    assert.equal(revokedHttp.status, 401);

    await server.identity.updateAccount("emp-west", { status: "disabled" });
    const disabledMcp = await mcpCall("deals_declarative", {}, westSess.token);
    assert.equal(disabledMcp.status, 401);

    // 9. Invocation audit records preserve delegatedUserId + delegatedDepartment + delegatedRegion
    const invs = await server.store.invocations.list({ apiId: "deals-declarative" });
    const okEastInv = invs.find((i) => i.outcome === "OK" && i.delegatedUserId === "emp-east");
    assert.ok(okEastInv);
    assert.equal(okEastInv.delegatedDepartment, "sales-east");
    assert.equal(okEastInv.delegatedRegion, "apac");
  } finally {
    await server.close();
  }
});
