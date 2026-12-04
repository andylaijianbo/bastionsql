const { test, describe } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { createStudioServer } = require("../../src/server");
const { createSqliteStore } = require("../../src/server/store/sqlite");
const { CODES } = require("../../src/kernel/errors");
const { ROLES } = require("../../src/kernel/roles");

process.env.NODE_ENV = process.env.NODE_ENV || "test";
process.env.DATAAPI_PARAM_HASH_KEY = "test_param_hash_key_strictly_32_bytes";
process.env.DATAAPI_SECRET_KEY = "test_secret_key_strictly_32_bytes_value";

const PLATFORM = (id = "root-admin") => ({ id, roles: [ROLES.PLATFORM_ADMIN] });
const DEV = (id, team) => ({ id, roles: [ROLES.DEVELOPER_OWNER], team });
const REVIEWER = (id, team) => ({ id, roles: [ROLES.REVIEWER], team });

function definitionFor(apiId) {
  return {
    api: {
      id: apiId,
      name: `API ${apiId}`,
      description: "Authorization test API",
      path: `/${apiId}`,
      method: "GET",
      operation: "SELECT",
      dataSource: "auth-ds",
      limits: { maxRows: 10, timeoutMs: 1000 }
    },
    sql: "SELECT id, name FROM auth_table;",
    params: [],
    fields: [
      { name: "id", type: "INTEGER", permission: "Allowed" },
      { name: "name", type: "TEXT", permission: "Allowed" }
    ]
  };
}

async function makeServer(storeFactory) {
  const srv = createStudioServer({
    ephemeral: !storeFactory,
    store: storeFactory ? storeFactory.store : undefined,
    allowedHosts: ["127.0.0.1", "localhost"]
  });
  await srv.store.datasources.create({
    id: "auth-ds",
    name: "Auth DS",
    dialect: "postgresql",
    status: "connected",
    connection: { host: "127.0.0.1", port: 5432, database: "testdb" }
  });
  return srv;
}

async function readyCandidate(srv, { apiId = "auth-api", ownerTeam = "team-b" } = {}) {
  const proposed = await srv.publication.propose({
    apiId,
    definition: definitionFor(apiId),
    proposedBy: DEV(`owner-${ownerTeam}`, ownerTeam)
  });
  assert.equal(proposed.candidate.state, "Ready", "candidate must be reviewable");
  return proposed.candidate.id;
}

function forbid(matcher) {
  return (err) => err.code === CODES.SQLAPI_FORBIDDEN && (!matcher || matcher.test(err.message));
}

describe("A01 service-level authorization", () => {
  test("approve rejects missing actor, empty roles and missing team", async () => {
    const srv = await makeServer();
    try {
      const candidateId = await readyCandidate(srv);

      await assert.rejects(
        () => srv.publication.approve({ candidateId, reviewer: { id: "no-roles" } }),
        forbid(/role|roles/i)
      );
      await assert.rejects(
        () => srv.publication.approve({ candidateId, reviewer: { id: "empty-roles", roles: [] } }),
        forbid(/role|roles/i)
      );
      await assert.rejects(
        () => srv.publication.approve({ candidateId, reviewer: { id: "orphan", roles: [ROLES.REVIEWER] } }),
        forbid(/team/i)
      );
      assert.equal((await srv.store.approvals.listForCandidate(candidateId)).length, 0, "no approval may persist");
    } finally {
      await srv.close();
    }
  });

  test("approve rejects a cross-team reviewer and leaves no approval or audit", async () => {
    const srv = await makeServer();
    try {
      const candidateId = await readyCandidate(srv, { ownerTeam: "team-b" });
      await assert.rejects(
        () => srv.publication.approve({ candidateId, reviewer: REVIEWER("team-a-reviewer", "team-a") }),
        forbid(/not authorized/i)
      );
      assert.equal((await srv.store.approvals.listForCandidate(candidateId)).length, 0);
      const audits = await srv.store.auditEvents.list({ action: "candidate.approve" });
      assert.equal(audits.length, 0, "rejected review must not be audited as success");
    } finally {
      await srv.close();
    }
  });

  test("same-team reviewer approves; platform admin works without a team", async () => {
    const srv = await makeServer();
    try {
      const candidateId = await readyCandidate(srv, { ownerTeam: "team-b" });
      const res = await srv.publication.approve({
        candidateId,
        reviewer: REVIEWER("team-b-reviewer", "team-b")
      });
      assert.equal(res.candidateState, "Ready");

      const platformCandidate = await readyCandidate(srv, { apiId: "auth-api-2", ownerTeam: "team-c" });
      const platformRes = await srv.publication.approve({
        candidateId: platformCandidate,
        reviewer: PLATFORM("platform-reviewer")
      });
      assert.equal(platformRes.candidateState, "Ready");
    } finally {
      await srv.close();
    }
  });

  test("activate/rollback enforce role and team scope", async () => {
    const srv = await makeServer();
    try {
      const candidateId = await readyCandidate(srv, { ownerTeam: "team-b" });

      await assert.rejects(
        () => srv.publication.activate({ candidateId, actor: REVIEWER("cross-reviewer", "team-a") }),
        forbid(/role|not authorized/i)
      );
      await assert.rejects(
        () => srv.publication.activate({ candidateId, actor: DEV("cross-dev", "team-a") }),
        forbid(/not authorized/i)
      );
      await assert.rejects(
        () => srv.publication.activate({ candidateId, actor: { id: "no-team-dev", roles: [ROLES.DEVELOPER_OWNER] } }),
        forbid(/team/i)
      );
      assert.equal((await srv.store.releases.list("auth-api")).length, 0, "no release may be created");

      const release = await srv.publication.activate({
        candidateId,
        actor: DEV("same-team-dev", "team-b")
      });
      assert.equal(release.releaseNo, 1);

      await assert.rejects(
        () => srv.publication.rollback({ apiId: "auth-api", toReleaseNo: 1, actor: DEV("other", "team-a") }),
        forbid(/not authorized/i)
      );
    } finally {
      await srv.close();
    }
  });

  test("propose requires roles and a team (or a platform role)", async () => {
    const srv = await makeServer();
    try {
      await assert.rejects(
        () => srv.publication.propose({ apiId: "no-role-api", definition: definitionFor("no-role-api"), proposedBy: { id: "x" } }),
        forbid(/role|roles/i)
      );
      await assert.rejects(
        () =>
          srv.publication.propose({
            apiId: "no-team-api",
            definition: definitionFor("no-team-api"),
            proposedBy: { id: "x", roles: [ROLES.DEVELOPER_OWNER] }
          }),
        forbid(/team/i)
      );
      assert.equal(await srv.store.apis.get("no-role-api"), null);
      assert.equal(await srv.store.apis.get("no-team-api"), null);

      const ok = await srv.publication.propose({
        apiId: "platform-api",
        definition: definitionFor("platform-api"),
        proposedBy: PLATFORM("platform-author")
      });
      assert.ok(ok.candidate);
    } finally {
      await srv.close();
    }
  });

  test("cross-team reviewer cannot activate (HTTP-known direct bypass)", async () => {
    const srv = await makeServer();
    try {
      const candidateId = await readyCandidate(srv, { ownerTeam: "team-b" });
      await assert.rejects(
        () =>
          srv.publication.activate({
            candidateId,
            actor: { id: "cross-reviewer", roles: [ROLES.REVIEWER], team: "team-a" }
          }),
        forbid()
      );
      assert.equal((await srv.store.activations.list("auth-api")).length, 0);
    } finally {
      await srv.close();
    }
  });

  test("sqlite store enforces the same authorization", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "dataapi-auth-sqlite-"));
    const store = createSqliteStore(path.join(tmp, "auth.sqlite"));
    const srv = await makeServer({ store });
    try {
      const candidateId = await readyCandidate(srv, { ownerTeam: "team-b" });
      await assert.rejects(
        () => srv.publication.approve({ candidateId, reviewer: REVIEWER("cross", "team-a") }),
        forbid()
      );
      await assert.rejects(
        () => srv.publication.activate({ candidateId, actor: REVIEWER("cross", "team-a") }),
        forbid()
      );
      assert.equal((await store.approvals.listForCandidate(candidateId)).length, 0);
      assert.equal((await store.releases.list("auth-api")).length, 0);
    } finally {
      await srv.close();
      await store.close();
      fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 });
    }
  });

  test("A04: idempotent propose never bypasses resource scope", async () => {
    const srv = await makeServer();
    try {
      const candidateId = await readyCandidate(srv, { ownerTeam: "team-b" });
      const definition = definitionFor("auth-api");

      await assert.rejects(
        () =>
          srv.publication.propose({
            apiId: "auth-api",
            definition,
            proposedBy: DEV("team-a-dev", "team-a")
          }),
        forbid(/not authorized/i)
      );
      assert.equal((await srv.store.candidates.list({ apiId: "auth-api" })).length, 1, "no extra candidate");

      const allowed = await srv.publication.propose({
        apiId: "auth-api",
        definition,
        proposedBy: PLATFORM("root-admin")
      });
      assert.equal(allowed.isIdempotent, true, "authorized caller still gets the idempotent candidate");
      assert.equal(allowed.candidate.id, candidateId);
    } finally {
      await srv.close();
    }
  });

  test("A04: cross-team HTTP propose with the same definition returns 403, not the candidate", async () => {
    const srv = await makeServer();
    const { url } = await srv.listen(0, "127.0.0.1");
    try {
      await srv.identity.createAccount({
        id: "tb-dev",
        name: "TB",
        roles: [ROLES.DEVELOPER_OWNER],
        team: "team-b"
      });
      const tbToken = (await srv.identity.issueAuthorToken({ accountId: "tb-dev" })).rawToken;
      await srv.identity.createAccount({
        id: "ta-dev",
        name: "TA",
        roles: [ROLES.DEVELOPER_OWNER],
        team: "team-a"
      });
      const taToken = (await srv.identity.issueAuthorToken({ accountId: "ta-dev" })).rawToken;

      const definition = definitionFor("http-idem-api");
      const post = (token) =>
        fetch(`${url}/manage/apis/http-idem-api/candidates`, {
          method: "POST",
          headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
          body: JSON.stringify({ definition })
        });

      const first = await post(tbToken);
      const firstText = await first.text();
      assert.equal(first.status, 200, firstText);
      const firstBody = JSON.parse(firstText);
      const candidateId = firstBody.candidate.id;

      const second = await post(taToken);
      const secondText = await second.text();
      assert.equal(second.status, 403, secondText);
      assert.equal(secondText.includes(candidateId), false, "cross-team response must not leak the candidate id");
      assert.equal((await srv.store.candidates.list({ apiId: "http-idem-api" })).length, 1);
    } finally {
      await srv.close();
    }
  });
});

describe("N1 token revocation is id-only", () => {
  test("raw token or hash cannot be used as a revoke id", async () => {
    const srv = await makeServer();
    try {
      await srv.identity.createAccount({ id: "revoke-user", name: "R", roles: [ROLES.DEVELOPER_OWNER], team: "t" });
      const issued = await srv.identity.issueAuthorToken({ accountId: "revoke-user" });
      assert.equal(await srv.identity.revokeAuthorToken(issued.rawToken), false, "raw token must not revoke");
      assert.ok(await srv.identity.authenticateAuthor(issued.rawToken), "token must still authenticate");
      assert.equal(await srv.identity.revokeAuthorToken(issued.id), true, "id must revoke");
      assert.equal(await srv.identity.authenticateAuthor(issued.rawToken), null);
    } finally {
      await srv.close();
    }
  });
});

describe("A03 single configuration source", () => {
  test("explicit storeConfig is validated and wins over global NODE_ENV", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "dataapi-store-cfg-"));
    const dbPath = path.join(tmp, "explicit.sqlite");
    const previousNodeEnv = process.env.NODE_ENV;
    process.env.NODE_ENV = "test";
    try {
      assert.throws(
        () => createStudioServer({ storeConfig: { type: "bogus" }, env: { NODE_ENV: "test" } }),
        (err) => err.code === CODES.SQLAPI_VALIDATION_FAILED
      );
      assert.throws(
        () => createStudioServer({ storeConfig: { type: "sqlite", path: 42 }, env: { NODE_ENV: "test" } }),
        (err) => err.code === CODES.SQLAPI_VALIDATION_FAILED
      );

      const srv = createStudioServer({
        env: { NODE_ENV: "test" },
        storeConfig: { type: "sqlite", path: dbPath },
        allowedHosts: ["127.0.0.1", "localhost"]
      });
      try {
        assert.equal(srv.store.kind, "sqlite", "explicit sqlite must not be downgraded to memory");
        await srv.store.consumers.create({ id: "explicit-store", name: "C" });
        assert.ok(await srv.store.consumers.get("explicit-store"));
      } finally {
        await srv.close();
        await srv.store.close();
      }
    } finally {
      if (previousNodeEnv === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = previousNodeEnv;
      fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 });
    }
  });

  test("instance env controls the dev bypass, not the global process env", async () => {
    const previous = process.env.DATAAPI_DEV_INSECURE;
    process.env.DATAAPI_DEV_INSECURE = "1";
    try {
      const srv = createStudioServer({
        env: { NODE_ENV: "test" },
        config: { store: { type: "memory" }, allowedHosts: [] }
      });
      try {
        await assert.rejects(
          () =>
            srv.datasources.register({
              id: "bypass-attempt",
              name: "Bypass",
              dialect: "postgresql",
              connection: { host: "evil.example.com", database: "db" },
              actor: PLATFORM()
            }),
          (err) => err.code === CODES.SQLAPI_VALIDATION_FAILED
        );
      } finally {
        await srv.close();
      }
    } finally {
      if (previous === undefined) delete process.env.DATAAPI_DEV_INSECURE;
      else process.env.DATAAPI_DEV_INSECURE = previous;
    }
  });
});

describe("MCP notification authentication", () => {
  test("invalid bearer tokens are rejected before any 202 notification response", async () => {
    const srv = createStudioServer({ ephemeral: true, allowedHosts: ["127.0.0.1", "localhost"] });
    const { url } = await srv.listen(0, "127.0.0.1");
    try {
      const invalid = await fetch(`${url}/mcp`, {
        method: "POST",
        headers: { Authorization: "Bearer dapi_invalid", "Content-Type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })
      });
      assert.equal(invalid.status, 401, "invalid token must not get 202");

      const nullId = await fetch(`${url}/mcp`, {
        method: "POST",
        headers: { Authorization: "Bearer dapi_invalid", "Content-Type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: null, method: "notifications/foo" })
      });
      assert.equal(nullId.status, 401);

      const revoked = await srv.store.consumers.create({ id: "mcp-revoked", name: "R" });
      const cred = await srv.identity.issueConsumerCredential(revoked.id);
      await srv.store.credentials.revoke(cred.credentialId);
      const revokedRes = await fetch(`${url}/mcp`, {
        method: "POST",
        headers: { Authorization: `Bearer ${cred.rawSecret}`, "Content-Type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })
      });
      assert.equal(revokedRes.status, 401, "revoked token must not get 202");

      const consumer = await srv.store.consumers.create({ id: "mcp-valid", name: "V" });
      const validCred = await srv.identity.issueConsumerCredential(consumer.id);
      const validRes = await fetch(`${url}/mcp`, {
        method: "POST",
        headers: { Authorization: `Bearer ${validCred.rawSecret}`, "Content-Type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })
      });
      assert.equal(validRes.status, 202, "valid notification must remain 202");
      assert.equal(await validRes.text(), "");
    } finally {
      await srv.close();
    }
  });

  test("MCP initialize advertises tools.listChanged only because it is implemented", async () => {
    const srv = createStudioServer({ ephemeral: true, allowedHosts: ["127.0.0.1", "localhost"] });
    const { url } = await srv.listen(0, "127.0.0.1");
    try {
      const consumer = await srv.store.consumers.create({ id: "mcp-init", name: "I" });
      const cred = await srv.identity.issueConsumerCredential(consumer.id);
      const res = await fetch(`${url}/mcp`, {
        method: "POST",
        headers: { Authorization: `Bearer ${cred.rawSecret}`, "Content-Type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} })
      });
      const body = await res.json();
      const capabilities = body.result?.capabilities?.tools;
      assert.ok(capabilities, "tools capability must exist");
      // Phase 0 deliberately did not claim this capability. G6 implements it:
      // the session stream delivers a real notifications/tools/list_changed,
      // which tests/server/mcp-protocol.test.js proves end to end, so the
      // capability is now advertised truthfully.
      assert.equal(capabilities.listChanged, true, "listChanged is advertised now that the notification is delivered");
    } finally {
      await srv.close();
    }
  });
});
describe("A06 failure limit and review-47 audit parsing", () => {
  async function listen(extraConfig = {}, options = {}) {
    const { createStudioServer } = require("../../src/server");
    const srv = createStudioServer({
      env: { NODE_ENV: "test", ...(options.env || {}) },
      config: {
        store: { type: "memory" },
        allowedHosts: ["127.0.0.1", "localhost"],
        limits: { authFailureLimitPerMin: 2, authFailureMaxBuckets: 3 },
        ...extraConfig
      },
      ...(options.serverOptions || {})
    });
    const { url } = await srv.listen(0, "127.0.0.1");
    return { srv, url };
  }
  const bad = (url, ip) =>
    fetch(`${url}/manage/apis`, {
      headers: { Authorization: "Bearer dapi_invalid_token", ...(ip ? { "X-Forwarded-For": ip } : {}) }
    });

  test("threshold, Retry-After, audit suppression and valid login unaffected", async () => {
    const { srv, url } = await listen();
    try {
      const first = await bad(url);
      const second = await bad(url);
      const third = await bad(url);
      assert.equal(first.status, 401);
      assert.equal(second.status, 401);
      assert.equal(third.status, 429, "the third failure exceeds the limit of 2");
      assert.ok(Number(third.headers.get("retry-after")) >= 1, "Retry-After must be present");
      const bodyText = await third.text();
      assert.equal(bodyText.includes("dapi_invalid_token"), false, "raw token must never be echoed");

      const failures = await srv.store.auditEvents.list({ action: "auth.failed" });
      assert.equal(failures.length, 2, "only allowed attempts are audited");
      const limited = await srv.store.auditEvents.list({ action: "auth.failed.limited" });
      assert.equal(limited.length, 1, "the first denial is recorded once");

      // A valid credential still works while the IP is rate limited for failures.
      const boot = await srv.identity.bootstrapAdmin({ id: "a06-admin" });
      const ok = await fetch(`${url}/manage/apis`, { headers: { Authorization: `Bearer ${boot.rawToken}` } });
      assert.equal(ok.status, 200, "valid authentication must not be blocked by failure buckets");
    } finally {
      await srv.close();
    }
  });

  test("forged X-Forwarded-For is ignored by default and honoured only via trustProxy", async () => {
    const direct = await listen();
    try {
      for (const ip of ["9.9.9.1", "9.9.9.2", "9.9.9.3"]) {
        await bad(direct.url, ip);
      }
      const fourth = await bad(direct.url, "9.9.9.4");
      assert.equal(fourth.status, 429, "rotating XFF values must not reset the bucket");
    } finally {
      await direct.srv.close();
    }

    const proxied = await listen({ trustProxy: true });
    try {
      // Both requests come from loopback, so the forwarded value is trusted.
      const a = await bad(proxied.url, "10.0.0.1");
      const b = await bad(proxied.url, "10.0.0.2");
      assert.equal(a.status, 401);
      assert.equal(b.status, 401, "distinct trusted IPs have distinct buckets");
    } finally {
      await proxied.srv.close();
    }
  });

  test("bucket cap cannot be bypassed by IP rotation through a trusted proxy", async () => {
    const proxied = await listen({ trustProxy: true });
    try {
      // Distinct trusted IPs get distinct buckets until the cap is reached;
      // further IPs share the overflow bucket so rotation cannot reset counts.
      const statuses = [];
      for (let i = 0; i < 6; i++) {
        const res = await bad(proxied.url, `203.0.113.${i}`);
        statuses.push(res.status);
      }
      assert.equal(statuses[0], 401, "first trusted IP starts its own bucket");
      assert.equal(statuses[1], 401, "second trusted IP starts its own bucket");
      const after = await bad(proxied.url, "203.0.113.200");
      assert.equal(after.status, 429, "overflow keys share one bounded bucket");
    } finally {
      await proxied.srv.close();
    }
  });

  test("audit limit parsing is strict and the store receives a number", async () => {
    const { srv, url } = await listen();
    try {
      const boot = await srv.identity.bootstrapAdmin({ id: "audit-admin" });
      const headers = { Authorization: `Bearer ${boot.rawToken}` };
      await srv.store.auditEvents.create({ action: "x", targetId: "t" });

      const captured = [];
      const original = srv.store.auditEvents.list.bind(srv.store.auditEvents);
      srv.store.auditEvents.list = async (filter) => {
        captured.push(filter);
        return original(filter);
      };
      try {
        const ok = await fetch(`${url}/manage/audit?limit=1`, { headers });
        assert.equal(ok.status, 200);
        assert.equal((await ok.json()).length, 1);
        assert.equal(typeof captured.at(-1).limit, "number", "store must receive a numeric limit");

        const unknown = await fetch(`${url}/manage/audit?since=2026-01-01`, { headers });
        assert.equal(unknown.status, 400, "unknown filters are rejected, not ignored");
        for (const badLimit of ["0", "-1", "1.5", "1e2", "abc", "1001"]) {
          const res = await fetch(`${url}/manage/audit?limit=${badLimit}`, { headers });
          assert.equal(res.status, 400, `limit=${badLimit} must be rejected`);
        }
        const dup = await fetch(`${url}/manage/audit?limit=1&limit=2`, { headers });
        assert.equal(dup.status, 400, "duplicate parameters are rejected");
        const tooLong = await fetch(`${url}/manage/audit?action=${"a".repeat(300)}`, { headers });
        assert.equal(tooLong.status, 400, "field length is bounded");
      } finally {
        srv.store.auditEvents.list = original;
      }
    } finally {
      await srv.close();
    }
  });
});

describe("review-66 debug HMAC and transaction", () => {
  test("debug invocation+audit are transactional and use the instance param key", async () => {
    const srv = createStudioServer({
      env: { NODE_ENV: "test", CUSTOM_PK: "instance-key-a" },
      config: {
        store: { type: "memory" },
        secrets: { secretKeyEnv: "DATAAPI_SECRET_KEY", paramHashKeyEnv: "CUSTOM_PK" },
        allowedHosts: ["127.0.0.1", "localhost"]
      },
      datasourceAdapters: {
        postgresql: {
          testConnection: async () => ({ ok: true }),
          executeQuery: async () => ({ rows: [{ v: "x" }], rowCount: 1, truncated: false, driverSql: "SELECT" })
        }
      }
    });
    const { url } = await srv.listen(0, "127.0.0.1");
    try {
      await srv.store.datasources.create({
        id: "dbg-ds",
        name: "dbg",
        dialect: "postgresql",
        status: "connected",
        connection: { host: "127.0.0.1", port: 5432, database: "d" }
      });
      const boot = await srv.identity.bootstrapAdmin({ id: "dbg-admin" });
      const headers = { Authorization: "Bearer " + boot.rawToken, "Content-Type": "application/json" };
      const propose = await fetch(url + "/manage/apis/dbg-api/candidates", {
        method: "POST",
        headers,
        body: JSON.stringify({
          definition: {
            api: {
              id: "dbg-api",
              name: "dbg",
              description: "d",
              path: "/dbg",
              method: "GET",
              dataSource: "dbg-ds",
              limits: { maxRows: 10, timeoutMs: 1000 }
            },
            sql: "SELECT :v AS v",
            params: [{ name: "v", type: "TEXT" }],
            fields: [{ name: "v", type: "TEXT", permission: "Allowed" }]
          }
        })
      });
      assert.equal(propose.status, 200, await propose.text());

      const res = await fetch(url + "/manage/apis/dbg-api/debug", { method: "POST", headers, body: JSON.stringify({ params: { v: "x" } }) });
      assert.equal(res.status, 200, await res.text());
      const invocations = await srv.store.invocations.list({ apiId: "dbg-api" });
      assert.equal(invocations.length, 1);
      const { hmacParamHash } = require("../../src/server/execution");
      assert.equal(invocations[0].paramHash, hmacParamHash({ v: "x" }, "instance-key-a"), "instance key must be used");
      const audits = await srv.store.auditEvents.list({ action: "api.debug" });
      assert.equal(audits.length, 1);
      assert.equal(JSON.stringify(audits).includes('"x"'), false, "audit must not contain raw parameter values");

      // Audit failure rolls the invocation back (same transaction).
      const originalAudit = srv.store.auditEvents.create.bind(srv.store.auditEvents);
      srv.store.auditEvents.create = async () => {
        throw new Error("audit down");
      };
      try {
        const failing = await fetch(url + "/manage/apis/dbg-api/debug", {
          method: "POST",
          headers,
          body: JSON.stringify({ params: { v: "y" } })
        });
        assert.ok(failing.status >= 500);
      } finally {
        srv.store.auditEvents.create = originalAudit;
      }
      assert.equal((await srv.store.invocations.list({ apiId: "dbg-api" })).length, 1, "failed debug must not persist an invocation");
    } finally {
      await srv.close();
    }
  });
});
