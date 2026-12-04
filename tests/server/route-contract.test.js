const { test, describe } = require("node:test");
const assert = require("node:assert/strict");
const { createStudioServer } = require("../../src/server");
const http = require("node:http");
const { createMockPgAdapter } = require("../helpers/mock-datasource");
const { CODES } = require("../../src/kernel/errors");
const { ROLES } = require("../../src/kernel/roles");

process.env.NODE_ENV = process.env.NODE_ENV || "test";
process.env.DATAAPI_PARAM_HASH_KEY = "test_param_hash_key_strictly_32_bytes";
process.env.DATAAPI_SECRET_KEY = "test_secret_key_strictly_32_bytes_value";

const PLATFORM = { id: "route-admin", roles: [ROLES.PLATFORM_ADMIN] };

function makeServer() {
  const mockPg = createMockPgAdapter();
  const srv = createStudioServer({
    ephemeral: true,
    allowedHosts: ["127.0.0.1", "localhost"],
    datasourceAdapters: { postgresql: mockPg }
  });
  return { srv, mockPg };
}

function definition(apiId, { path, method = "GET", sql = "SELECT 1 AS x;", params = [] } = {}) {
  return {
    api: {
      id: apiId,
      name: `API ${apiId}`,
      description: "Route contract API",
      path,
      method,
      operation: "SELECT",
      dataSource: "route-ds",
      limits: { maxRows: 10, timeoutMs: 1000 }
    },
    sql,
    params,
    fields: [{ name: "x", type: "INTEGER", permission: "Allowed" }]
  };
}

async function publish(srv, apiId, def) {
  const proposed = await srv.publication.propose({ apiId, definition: def, proposedBy: PLATFORM });
  if (proposed.candidate.state !== "Ready") {
    await srv.publication.approve({ candidateId: proposed.candidate.id, reviewer: PLATFORM });
  }
  return srv.publication.activate({ candidateId: proposed.candidate.id, actor: PLATFORM });
}

describe("T01/T02 route canonicalisation and conflicts", () => {
  test("lowercase HTTP methods are rejected at propose time", async () => {
    const { srv } = makeServer();
    try {
      await srv.store.datasources.create({ id: "route-ds", name: "Route DS", dialect: "postgresql" });
      await assert.rejects(
        () =>
          srv.publication.propose({
            apiId: "lower-api",
            definition: definition("lower-api", { path: "/lower", method: "get" }),
            proposedBy: PLATFORM
          }),
        (err) => err.code === CODES.SQLAPI_DEFINITION_INVALID
      );
      assert.equal(await srv.store.apis.get("lower-api"), null);
    } finally {
      await srv.close();
    }
  });

  test("same path cannot be published twice", async () => {
    const { srv } = makeServer();
    try {
      await srv.store.datasources.create({ id: "route-ds", name: "Route DS", dialect: "postgresql" });
      await publish(srv, "same-a", definition("same-a", { path: "/same" }));
      await assert.rejects(
        () => publish(srv, "same-b", definition("same-b", { path: "/same", sql: "SELECT 2 AS x;" })),
        (err) => err.code === CODES.SQLAPI_ROUTE_CONFLICT
      );
      assert.equal((await srv.store.releases.list("same-b")).length, 0);
      assert.ok(!(await srv.store.apis.get("same-b")).activeReleaseNo);
    } finally {
      await srv.close();
    }
  });

  test("different parameter names for the same template conflict", async () => {
    const { srv } = makeServer();
    try {
      await srv.store.datasources.create({ id: "route-ds", name: "Route DS", dialect: "postgresql" });
      await publish(srv, "orders-one", definition("orders-one", { path: "/orders/:id", sql: "SELECT :id AS x;", params: [{ name: "id", type: "TEXT", source: "path" }] }));
      await assert.rejects(
        () => publish(srv, "orders-two", definition("orders-two", { path: "/orders/:other", sql: "SELECT :other AS x;", params: [{ name: "other", type: "TEXT", source: "path" }] })),
        (err) => err.code === CODES.SQLAPI_ROUTE_CONFLICT
      );
      assert.equal((await srv.store.releases.list("orders-two")).length, 0);
    } finally {
      await srv.close();
    }
  });

  test("static and parameter routes overlap deterministically in both orders", async () => {
    for (const order of ["static-first", "param-first"]) {
      const { srv } = makeServer();
      try {
        await srv.store.datasources.create({ id: "route-ds", name: "Route DS", dialect: "postgresql" });
        const staticDef = definition("static-api", { path: "/things/me" });
        const paramDef = definition("param-api", { path: "/things/:id", sql: "SELECT :id AS x;", params: [{ name: "id", type: "TEXT", source: "path" }] });
        if (order === "static-first") {
          await publish(srv, "static-api", staticDef);
          await assert.rejects(() => publish(srv, "param-api", paramDef), (err) => err.code === CODES.SQLAPI_ROUTE_CONFLICT);
        } else {
          await publish(srv, "param-api", paramDef);
          await assert.rejects(() => publish(srv, "static-api", staticDef), (err) => err.code === CODES.SQLAPI_ROUTE_CONFLICT);
        }
      } finally {
        await srv.close();
      }
    }
  });

  test("invalid or duplicate path parameters are rejected", async () => {
    const { srv } = makeServer();
    try {
      await srv.store.datasources.create({ id: "route-ds", name: "Route DS", dialect: "postgresql" });
      await assert.rejects(
        () =>
          srv.publication.propose({
            apiId: "dup-param",
            definition: definition("dup-param", { path: "/a/:id/:id" }),
            proposedBy: PLATFORM
          }),
        (err) => err.code === CODES.SQLAPI_DEFINITION_INVALID
      );
      await assert.rejects(
        () =>
          srv.publication.propose({
            apiId: "bad-param",
            definition: definition("bad-param", { path: "/a/:" }),
            proposedBy: PLATFORM
          }),
        (err) => err.code === CODES.SQLAPI_DEFINITION_INVALID
      );
    } finally {
      await srv.close();
    }
  });

  test("runtime picks the most specific route regardless of store order", async () => {
    for (const order of ["static-first", "param-first"]) {
      const { srv, mockPg } = makeServer();
      try {
        const { url } = await srv.listen(0, "127.0.0.1");
        mockPg.seedMockTable("route-ds", "t", []);
        await srv.store.datasources.create({
          id: "route-ds",
          name: "Route DS",
          dialect: "postgresql",
          status: "connected",
          connection: { host: "127.0.0.1", port: 5432, database: "testdb" }
        });

        const seed = async (apiId, path) => {
          await srv.store.apis.upsert({ id: apiId, name: apiId, ownerTeam: "default", activeReleaseNo: 1 });
          await srv.store.releases.create({
            apiId,
            releaseNo: 1,
            candidateId: `c-${apiId}`,
            definitionHash: `h-${apiId}`,
            definition: definition(apiId, { path }),
            analysis: { isReadOnly: true },
            approvals: []
          });
        };
        if (order === "static-first") {
          await seed("static-api", "/pick/me");
          await seed("param-api", "/pick/:id");
        } else {
          await seed("param-api", "/pick/:id");
          await seed("static-api", "/pick/me");
        }

        const consumer = await srv.identity.createConsumer({ id: "route-consumer", name: "C" });
        const cred = await srv.identity.issueConsumerCredential(consumer.id);
        for (const apiId of ["static-api", "param-api"]) {
          await srv.store.bindings.create({
            consumerId: consumer.id,
            apiId,
            environment: "prod",
            allowedFields: ["x"]
          });
        }

        const res = await fetch(`${url}/svc/pick/me`, { headers: { Authorization: `Bearer ${cred.rawSecret}` } });
        assert.equal(res.status, 200);
        const body = await res.json();
        assert.equal(body.meta.api, "static-api", `static route must win (${order})`);
      } finally {
        await srv.close();
      }
    }
  });
});
async function realHttpServer(def) {
  const { srv, mockPg } = makeServer();
  const { url } = await srv.listen(0, "127.0.0.1");
  mockPg.seedMockTable("route-ds", "t", []);
  await srv.store.datasources.create({
    id: "route-ds",
    name: "Route DS",
    dialect: "postgresql",
    status: "connected",
    connection: { host: "127.0.0.1", port: 5432, database: "testdb" }
  });
  const proposed = await srv.publication.propose({ apiId: def.api.id, definition: def, proposedBy: PLATFORM });
  if (proposed.candidate.state !== "Ready") {
    await srv.publication.approve({ candidateId: proposed.candidate.id, reviewer: PLATFORM });
  }
  await srv.publication.activate({ candidateId: proposed.candidate.id, actor: PLATFORM });
  const consumer = await srv.identity.createConsumer({ id: `c-${def.api.id}`, name: "C" });
  const cred = await srv.identity.issueConsumerCredential(consumer.id);
  await srv.store.bindings.create({
    consumerId: consumer.id,
    apiId: def.api.id,
    environment: "prod",
    allowedFields: ["x"]
  });
  return { srv, url, token: cred.rawSecret };
}

describe("T03 brace/colon parser unification", () => {
  test("brace and colon templates for the same route conflict in both orders", async () => {
    for (const first of ["brace", "colon"]) {
      const { srv } = makeServer();
      try {
        await srv.store.datasources.create({ id: "route-ds", name: "DS", dialect: "postgresql" });
        const brace = definition("templ-brace", { path: "/templ/{id}", sql: "SELECT :id AS x;", params: [{ name: "id", source: "path" }] });
        const colon = definition("templ-colon", { path: "/templ/:other", sql: "SELECT :other AS x;", params: [{ name: "other", source: "path" }] });
        if (first === "brace") {
          await publish(srv, "templ-brace", brace);
          await assert.rejects(() => publish(srv, "templ-colon", colon), (err) => err.code === CODES.SQLAPI_ROUTE_CONFLICT);
        } else {
          await publish(srv, "templ-colon", colon);
          await assert.rejects(() => publish(srv, "templ-brace", brace), (err) => err.code === CODES.SQLAPI_ROUTE_CONFLICT);
        }
      } finally {
        await srv.close();
      }
    }
  });

  test("two brace templates with different parameter names conflict", async () => {
    const { srv } = makeServer();
    try {
      await srv.store.datasources.create({ id: "route-ds", name: "DS", dialect: "postgresql" });
      await publish(srv, "t-one", definition("t-one", { path: "/templ/{id}", sql: "SELECT :id AS x;", params: [{ name: "id", source: "path" }] }));
      await assert.rejects(
        () => publish(srv, "t-two", definition("t-two", { path: "/templ/{other}", sql: "SELECT :other AS x;", params: [{ name: "other", source: "path" }] })),
        (err) => err.code === CODES.SQLAPI_ROUTE_CONFLICT
      );
      assert.equal((await srv.store.releases.list("t-two")).length, 0);
    } finally {
      await srv.close();
    }
  });

  test("path parameters must be declared and sources must be valid", async () => {
    const { srv } = makeServer();
    try {
      await srv.store.datasources.create({ id: "route-ds", name: "DS", dialect: "postgresql" });
      await assert.rejects(
        () => srv.publication.propose({ apiId: "undeclared", definition: definition("undeclared", { path: "/u/{id}" }), proposedBy: PLATFORM }),
        (err) => err.code === CODES.SQLAPI_DEFINITION_INVALID
      );
      await assert.rejects(
        () =>
          srv.publication.propose({
            apiId: "bad-source",
            definition: definition("bad-source", { path: "/b/{id}", params: [{ name: "id", source: "cookie" }] }),
            proposedBy: PLATFORM
          }),
        (err) => err.code === CODES.SQLAPI_DEFINITION_INVALID
      );
      await assert.rejects(
        () =>
          srv.publication.propose({
            apiId: "path-source-missing",
            definition: definition("path-source-missing", { path: "/c", params: [{ name: "id", source: "path" }] }),
            proposedBy: PLATFORM
          }),
        (err) => err.code === CODES.SQLAPI_DEFINITION_INVALID
      );
    } finally {
      await srv.close();
    }
  });

  test("static route text is literal: dots do not act as regex wildcards", async () => {
    const def = definition("file-api", { path: "/file.json" });
    const { srv, url, token } = await realHttpServer(def);
    try {
      const exact = await fetch(`${url}/svc/file.json`, { headers: { Authorization: `Bearer ${token}` } });
      assert.equal(exact.status, 200, await exact.text());
      const near = await fetch(`${url}/svc/fileXjson`, { headers: { Authorization: `Bearer ${token}` } });
      assert.equal(near.status, 404, "a dot must not match an arbitrary character");
    } finally {
      await srv.close();
    }
  });

  test("brace path params bind per declaration over real HTTP", async () => {
    const def = definition("templ-live", {
      path: "/templ-live/{id}",
      sql: "SELECT :id AS x;",
      params: [{ name: "id", type: "TEXT", required: true, source: "path" }]
    });
    const { srv, url, token } = await realHttpServer(def);
    try {
      const ok = await fetch(`${url}/svc/templ-live/abc`, { headers: { Authorization: `Bearer ${token}` } });
      assert.equal(ok.status, 200, await ok.text());

      const missing = await fetch(`${url}/svc/templ-live`, { headers: { Authorization: `Bearer ${token}` } });
      assert.equal(missing.status, 404);

      const encodedSlash = await fetch(`${url}/svc/templ-live/a%2Fb`, { headers: { Authorization: `Bearer ${token}` } });
      assert.equal(encodedSlash.status, 400, "encoded path separators are rejected");

      const duplicated = await fetch(`${url}/svc/templ-live/abc?id=1`, { headers: { Authorization: `Bearer ${token}` } });
      assert.equal(duplicated.status, 400, "path params must not be overridden through the query string");

      const getBodyStatus = await new Promise((resolve) => {
        const port = new URL(url).port;
        const req = http.request(
          {
            host: "127.0.0.1",
            port,
            path: "/svc/templ-live/abc",
            method: "GET",
            headers: {
              Authorization: `Bearer ${token}`,
              "Content-Type": "application/json",
              "Content-Length": 8
            }
          },
          (res) => {
            res.resume();
            resolve(res.statusCode);
          }
        );
        req.on("error", () => resolve(0));
        req.end('{"id":1}');
      });
      assert.equal(getBodyStatus, 400, "GET requests must not carry a body");
    } finally {
      await srv.close();
    }
  });
});
describe("T03b reserved parameter names and own-property binding", () => {
  test("dangerous parameter names are rejected by the shared parser", () => {
    const { parseRoutePath, matchRoute } = require("../../src/server/route");
    for (const name of ["__proto__", "constructor", "prototype"]) {
      assert.equal(parseRoutePath(`/p/{${name}}`).valid, false, `brace {${name}} must be invalid`);
      assert.equal(parseRoutePath(`/p/:${name}`).valid, false, `colon :${name} must be invalid`);
    }
    const unsafe = matchRoute("/p/{__proto__}", "/p/value");
    assert.equal(unsafe.matched, false, "an unsafe template must never match");
  });

  test("captured parameters are own data properties and never pollute Object.prototype", () => {
    const { matchRoute } = require("../../src/server/route");
    const result = matchRoute("/p/{id}", "/p/value");
    assert.equal(result.matched, true);
    assert.equal(Object.prototype.hasOwnProperty.call(result.params, "id"), true);
    assert.equal(result.params.id, "value");
    assert.equal(typeof result.params.constructor, "function");
    assert.equal({}.polluted, undefined);
  });

  test("propose rejects a template with a reserved parameter name", async () => {
    const { srv } = makeServer();
    try {
      await srv.store.datasources.create({ id: "route-ds", name: "DS", dialect: "postgresql" });
      await assert.rejects(
        () =>
          srv.publication.propose({
            apiId: "proto-api",
            definition: definition("proto-api", { path: "/p/{__proto__}", params: [{ name: "__proto__", source: "path" }] }),
            proposedBy: PLATFORM
          }),
        (err) => err.code === CODES.SQLAPI_DEFINITION_INVALID
      );
      assert.equal(await srv.store.apis.get("proto-api"), null);
    } finally {
      await srv.close();
    }
  });
});
