const { test, describe, before, after } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { createStudioServer } = require("../../src/server");
const { createMemoryStore, deepClone } = require("../../src/server/store");
const { createSqliteStore } = require("../../src/server/store/sqlite");
const { CODES } = require("../../src/kernel/errors");
const { ROLES } = require("../../src/kernel/roles");

process.env.NODE_ENV = "test";
process.env.DATAAPI_PARAM_HASH_KEY = "test_param_hash_key_strictly_32_bytes";
process.env.DATAAPI_SECRET_KEY = "test_secret_key_strictly_32_bytes_value";

function removeDirWithRetry(dir, attempts = 20) {
  for (let i = 0; i < attempts; i++) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
      return;
    } catch (err) {
      if (i === attempts - 1) throw err;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100);
    }
  }
}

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

const DEFINITION = {
  api: {
    id: "tx-api",
    name: "Transaction API",
    description: "Isolation boundary test",
    path: "/tx",
    method: "GET",
    operation: "SELECT",
    dataSource: "tx-ds",
    limits: { maxRows: 10, timeoutMs: 1000 }
  },
  sql: "SELECT id, name FROM tx_table;",
  params: [],
  fields: [
    { name: "id", type: "INTEGER", permission: "Allowed" },
    { name: "name", type: "TEXT", permission: "Allowed" }
  ]
};

function failingAudit(store, { onlyTargetId = null } = {}) {
  const orig = store.auditEvents.create.bind(store.auditEvents);
  store.auditEvents.create = async (event) => {
    if (onlyTargetId && event.targetId !== onlyTargetId) {
      return orig(event);
    }
    throw new Error("Audit log disk full simulation");
  };
  return () => {
    store.auditEvents.create = orig;
  };
}

async function seedActivation(server, { apiId = "tx-api", dsId = "tx-ds", definition = DEFINITION } = {}) {
  const existingDs = await server.store.datasources.get(dsId);
  if (!existingDs) {
    await server.store.datasources.create({
      id: dsId,
      name: "TX DS",
      dialect: "postgresql",
      status: "connected",
      connection: { host: "127.0.0.1", port: 5432, database: "testdb" }
    });
  }
  const proposed = await server.publication.propose({
    apiId,
    definition: { ...definition, api: { ...definition.api, id: apiId, dataSource: dsId } },
    proposedBy: { id: "author-1", roles: [ROLES.DEVELOPER_OWNER], team: "tx-team" }
  });
  await server.publication.approve({
    candidateId: proposed.candidate.id,
    reviewer: { id: "reviewer-1", roles: [ROLES.REVIEWER, ROLES.PLATFORM_ADMIN] },
    decision: "approve"
  });
  return proposed.candidate.id;
}

function definitionFor(apiId, { path = "/tx", sql = "SELECT id, name FROM tx_table;" } = {}) {
  return {
    api: { ...DEFINITION.api, id: apiId, path },
    sql,
    params: [],
    fields: DEFINITION.fields.map((f) => ({ ...f }))
  };
}

describe("R01 memory store transactions", () => {
  let server;
  let url;
  let adminToken;

  before(async () => {
    server = createStudioServer({ ephemeral: true, allowedHosts: ["127.0.0.1", "localhost"] });
    ({ url } = await server.listen(0, "127.0.0.1"));
    const boot = await server.identity.bootstrapAdmin({ id: "root-admin" });
    adminToken = boot.rawToken;
  });

  after(async () => {
    await server.close();
  });

  test("consumer create is fully rolled back when audit write fails", async () => {
    const restore = failingAudit(server.store);
    try {
      const res = await jsonFetch(`${url}/manage/consumers`, {
        method: "POST",
        headers: { Authorization: `Bearer ${adminToken}` },
        body: { id: "rollback-consumer", name: "Rollback Consumer" }
      });
      assert.ok(res.status >= 500, `expected 5xx, got ${res.status}`);
    } finally {
      restore();
    }
    assert.equal(
      await server.store.consumers.get("rollback-consumer"),
      null,
      "consumer must not persist when the audit write fails"
    );
  });

  test("binding revoke is rolled back when audit write fails", async () => {
    const consumer = await server.identity.createConsumer({ id: "bind-rollback-consumer", name: "C" });
    const binding = await server.store.bindings.create({
      consumerId: consumer.id,
      apiId: "tx-api",
      environment: "prod",
      allowedFields: []
    });
    const restore = failingAudit(server.store);
    try {
      const res = await jsonFetch(`${url}/manage/bindings/${binding.id}/revoke`, {
        method: "POST",
        headers: { Authorization: `Bearer ${adminToken}` }
      });
      assert.ok(res.status >= 500, `expected 5xx, got ${res.status}`);
    } finally {
      restore();
    }
    const after = await server.store.bindings.get(binding.id);
    assert.ok(after, "binding must still exist");
    assert.ok(!after.revokedAt, "binding must not be revoked after failed audit");
  });

  test("account disable and token revoke are rolled back when audit write fails", async () => {
    await server.identity.createAccount({
      id: "disable-target",
      name: "Disable Target",
      roles: [ROLES.DEVELOPER_OWNER],
      team: "target-team",
      status: "active"
    });
    const issued = await server.identity.issueAuthorToken({ accountId: "disable-target", name: "T" });

    const restore = failingAudit(server.store);
    try {
      const res = await jsonFetch(`${url}/manage/accounts/disable-target`, {
        method: "PATCH",
        headers: { Authorization: `Bearer ${adminToken}` },
        body: { status: "disabled" }
      });
      assert.ok(res.status >= 500, `expected 5xx, got ${res.status}`);
    } finally {
      restore();
    }

    const account = await server.store.accounts.get("disable-target");
    assert.equal(account.status, "active", "account must remain active");
    const token = await server.store.authorTokens.getById(issued.id);
    assert.ok(!token.revokedAt, "token must remain unrevoked");
  });

  test("candidate activate is rolled back when audit write fails", async () => {
    const candidateId = await seedActivation(server);
    const restore = failingAudit(server.store);
    try {
      const res = await jsonFetch(`${url}/manage/candidates/${candidateId}/activate`, {
        method: "POST",
        headers: { Authorization: `Bearer ${adminToken}` }
      });
      assert.ok(res.status >= 500, `expected 5xx, got ${res.status}`);
    } finally {
      restore();
    }

    const api = await server.store.apis.get("tx-api");
    assert.ok(!api.activeReleaseNo, "active release pointer must stay unset");
    assert.equal((await server.store.releases.list("tx-api")).length, 0, "no release must be created");
    assert.equal((await server.store.candidates.get(candidateId)).state, "Ready", "candidate state unchanged");
    assert.equal((await server.store.activations.list("tx-api")).length, 0, "no activation history");
  });

  test("candidate rollback is rolled back when audit write fails", async () => {
    await server.store.apis.upsert({ id: "rb-api", name: "RB", activeReleaseNo: 1 });
    await server.store.releases.create({
      apiId: "rb-api",
      releaseNo: 1,
      candidateId: "c1",
      definitionHash: "h1",
      activatedBy: "root-admin",
      definition: { api: { name: "RB", path: "/rb", method: "GET" }, sql: "SELECT 1;", fields: [], params: [] },
      analysis: { isReadOnly: true },
      approvals: []
    });
    await server.store.releases.create({
      apiId: "rb-api",
      releaseNo: 2,
      candidateId: "c2",
      definitionHash: "h2",
      activatedBy: "root-admin",
      definition: { api: { name: "RB", path: "/rb", method: "GET" }, sql: "SELECT 2;", fields: [], params: [] },
      analysis: { isReadOnly: true },
      approvals: []
    });
    await server.store.apis.upsert({ id: "rb-api", activeReleaseNo: 2 });

    const restore = failingAudit(server.store);
    try {
      const res = await jsonFetch(`${url}/manage/apis/rb-api/rollback`, {
        method: "POST",
        headers: { Authorization: `Bearer ${adminToken}` },
        body: { toReleaseNo: 1 }
      });
      assert.ok(res.status >= 500, `expected 5xx, got ${res.status}`);
    } finally {
      restore();
    }

    const api = await server.store.apis.get("rb-api");
    assert.equal(api.activeReleaseNo, 2, "active pointer must remain at release 2");
  });

  test("every successful operation writes exactly one matching audit event", async () => {
    const res = await jsonFetch(`${url}/manage/consumers`, {
      method: "POST",
      headers: { Authorization: `Bearer ${adminToken}` },
      body: { id: "audit-once-consumer", name: "Audit Once" }
    });
    assert.equal(res.status, 200);
    const events = await server.store.auditEvents.list({ action: "consumer.create", targetId: "audit-once-consumer" });
    assert.equal(events.length, 1, "exactly one audit event expected");
  });

  test("store.transaction rolls back direct usage and supports nesting", async () => {
    const store = createMemoryStore();
    await assert.rejects(
      () =>
        store.transaction(async () => {
          await store.consumers.create({ id: "tx-direct", name: "Direct" });
          throw new Error("boom");
        }),
      /boom/
    );
    assert.equal(await store.consumers.get("tx-direct"), null);

    await store.transaction(async () => {
      await store.transaction(async () => {
        await store.consumers.create({ id: "tx-nested", name: "Nested" });
      });
      await store.consumers.create({ id: "tx-outer", name: "Outer" });
    });
    assert.ok(await store.consumers.get("tx-nested"), "nested transaction must commit with the outer one");
    assert.ok(await store.consumers.get("tx-outer"));
  });

  test("reads outside a transaction never observe uncommitted state", async () => {
    const store = createMemoryStore();
    let signalStarted;
    const started = new Promise((resolve) => {
      signalStarted = resolve;
    });
    let release;
    const gate = new Promise((resolve) => {
      release = resolve;
    });

    const tx = store.transaction(async () => {
      await store.consumers.create({ id: "tx-pending", name: "Pending" });
      signalStarted();
      await gate;
    });

    await started;
    assert.equal(await store.consumers.get("tx-pending"), null, "uncommitted consumer must stay invisible");

    // A concurrent non-transactional write must not be lost by the later commit.
    const concurrent = store.invocations.create({ id: "inv-concurrent", apiId: "tx-api" });
    release();
    await tx;
    await concurrent;

    assert.ok(await store.consumers.get("tx-pending"), "committed consumer must be visible");
    const invs = await store.invocations.list({ apiId: "tx-api" });
    assert.ok(
      invs.some((i) => i.id === "inv-concurrent"),
      "concurrent write must not be overwritten by the transaction snapshot"
    );
  });
});

describe("R01 direct service transactions", () => {
  let server;

  before(async () => {
    server = createStudioServer({ ephemeral: true, allowedHosts: ["127.0.0.1", "localhost"] });
    await server.identity.bootstrapAdmin({ id: "root-admin" });
  });

  after(async () => {
    await server.close();
  });

  test("publication.propose rolls back the API and candidate when its audit fails", async () => {
    const restore = failingAudit(server.store);
    try {
      await assert.rejects(
        () =>
          server.publication.propose({
            apiId: "direct-propose",
            definition: { ...DEFINITION, api: { ...DEFINITION.api, id: "direct-propose" } },
            proposedBy: { id: "author-1", roles: [ROLES.DEVELOPER_OWNER], team: "team-a" }
          }),
        /Audit log disk full/
      );
    } finally {
      restore();
    }
    assert.equal(await server.store.apis.get("direct-propose"), null, "API must not be created");
    const candidates = await server.store.candidates.list({ apiId: "direct-propose" });
    assert.equal(candidates.length, 0, "no candidate must be created");
  });

  test("publication.activate rolls back the active pointer when its audit fails", async () => {
    const candidateId = await seedActivation(server);
    const restore = failingAudit(server.store);
    try {
      await assert.rejects(
        () =>
          server.publication.activate({
            candidateId,
            actor: { id: "root-admin", roles: [ROLES.PLATFORM_ADMIN], team: "platform" }
          }),
        /Audit log disk full/
      );
    } finally {
      restore();
    }
    assert.ok(!(await server.store.apis.get("tx-api")).activeReleaseNo);
    assert.equal((await server.store.releases.list("tx-api")).length, 0);
  });

  test("identity.updateAccount rolls back token revocation when its audit fails", async () => {
    await server.identity.createAccount({
      id: "direct-disable",
      name: "Direct Disable",
      roles: [ROLES.DEVELOPER_OWNER],
      team: "team-d"
    });
    const issued = await server.identity.issueAuthorToken({ accountId: "direct-disable", name: "T" });

    const restore = failingAudit(server.store);
    try {
      await assert.rejects(
        () =>
          server.identity.updateAccount(
            "direct-disable",
            { status: "disabled" },
            { id: "root-admin", roles: [ROLES.PLATFORM_ADMIN] }
          ),
        /Audit log disk full/
      );
    } finally {
      restore();
    }
    assert.equal((await server.store.accounts.get("direct-disable")).status, "active");
    assert.ok(!(await server.store.authorTokens.getById(issued.id)).revokedAt, "token must stay unrevoked");
  });

  test("direct service calls write exactly one audit event each", async () => {
    const created = await server.identity.createConsumer({ id: "direct-audited", name: "Direct Audited" });
    const events = await server.store.auditEvents.list({ action: "consumer.create", targetId: created.id });
    assert.equal(events.length, 1, "direct createConsumer must emit exactly one audit event");

    const fresh = createStudioServer({ ephemeral: true, allowedHosts: ["127.0.0.1", "localhost"] });
    try {
      await fresh.identity.bootstrapAdmin({ id: "boot-audited" });
      const bootstrapEvents = await fresh.store.auditEvents.list({
        action: "account.bootstrap",
        targetId: "boot-audited"
      });
      assert.equal(bootstrapEvents.length, 1, "bootstrap must write exactly one audit event");
    } finally {
      await fresh.close();
    }
  });

  test("bootstrap rolls back the account and token when its audit fails", async () => {
    const fresh = createStudioServer({ ephemeral: true, allowedHosts: ["127.0.0.1", "localhost"] });
    const restore = failingAudit(fresh.store);
    try {
      await assert.rejects(() => fresh.identity.bootstrapAdmin({ id: "boot-fail" }), /Audit log disk full/);
    } finally {
      restore();
    }
    assert.equal(await fresh.store.accounts.get("boot-fail"), null, "account must be rolled back");
    assert.equal((await fresh.store.authorTokens.list()).length, 0, "token must be rolled back");
    await fresh.close();
  });
});

describe("R01 sqlite store transactions", () => {
  let tmpDir;
  let server;
  let url;
  let adminToken;
  let store;

  before(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "dataapi-tx-sqlite-"));
    store = createSqliteStore(path.join(tmpDir, "tx.sqlite"));
    server = createStudioServer({ store, allowedHosts: ["127.0.0.1", "localhost"] });
    ({ url } = await server.listen(0, "127.0.0.1"));
    const boot = await server.identity.bootstrapAdmin({ id: "sqlite-admin" });
    adminToken = boot.rawToken;
  });

  after(async () => {
    await server.close();
    await store.close();
    removeDirWithRetry(tmpDir);
  });

  test("consumer create is fully rolled back when audit write fails", async () => {
    const restore = failingAudit(store);
    try {
      const res = await jsonFetch(`${url}/manage/consumers`, {
        method: "POST",
        headers: { Authorization: `Bearer ${adminToken}` },
        body: { id: "sqlite-rollback-consumer", name: "Rollback" }
      });
      assert.ok(res.status >= 500, `expected 5xx, got ${res.status}`);
    } finally {
      restore();
    }
    assert.equal(await store.consumers.get("sqlite-rollback-consumer"), null);
  });

  test("candidate activate is rolled back when audit write fails", async () => {
    const candidateId = await seedActivation(server);
    const restore = failingAudit(store);
    try {
      const res = await jsonFetch(`${url}/manage/candidates/${candidateId}/activate`, {
        method: "POST",
        headers: { Authorization: `Bearer ${adminToken}` }
      });
      assert.ok(res.status >= 500, `expected 5xx, got ${res.status}`);
    } finally {
      restore();
    }
    const api = await store.apis.get("tx-api");
    assert.ok(!api.activeReleaseNo, "active release pointer must stay unset");
    assert.equal((await store.releases.list("tx-api")).length, 0);
    assert.equal((await store.candidates.get(candidateId)).state, "Ready");
  });

  test("concurrent success and failure do not interfere with each other", async () => {
    const restore = failingAudit(store, { onlyTargetId: "concurrent-fail" });
    try {
      const [good, bad] = await Promise.all([
        jsonFetch(`${url}/manage/consumers`, {
          method: "POST",
          headers: { Authorization: `Bearer ${adminToken}` },
          body: { id: "concurrent-ok", name: "OK" }
        }),
        jsonFetch(`${url}/manage/consumers`, {
          method: "POST",
          headers: { Authorization: `Bearer ${adminToken}` },
          body: { id: "concurrent-fail", name: "FAIL" }
        })
      ]);
      assert.equal(good.status, 200);
      assert.ok(bad.status >= 500);
    } finally {
      restore();
    }
    assert.ok(await store.consumers.get("concurrent-ok"), "successful request must be committed");
    assert.equal(await store.consumers.get("concurrent-fail"), null, "failed request must be rolled back");
  });

  test("store.transaction rolls back and supports nesting", async () => {
    await assert.rejects(
      () =>
        store.transaction(async () => {
          await store.consumers.create({ id: "sqlite-direct", name: "Direct" });
          throw new Error("boom");
        }),
      /boom/
    );
    assert.equal(await store.consumers.get("sqlite-direct"), null);

    await store.transaction(async () => {
      await store.transaction(async () => {
        await store.consumers.create({ id: "sqlite-nested", name: "Nested" });
      });
    });
    assert.ok(await store.consumers.get("sqlite-nested"));
  });

  test("binding revoke and account disable roll back when audit fails (parity)", async () => {
    const consumer = await server.identity.createConsumer({ id: "sq-bind-consumer", name: "SQ" });
    const binding = await store.bindings.create({
      consumerId: consumer.id,
      apiId: "tx-api",
      environment: "prod",
      allowedFields: []
    });
    await server.identity.createAccount({
      id: "sq-disable",
      name: "SQ Disable",
      roles: [ROLES.DEVELOPER_OWNER],
      team: "sq-team"
    });
    const issued = await server.identity.issueAuthorToken({ accountId: "sq-disable", name: "T" });

    const restore = failingAudit(store);
    try {
      const bindRes = await jsonFetch(`${url}/manage/bindings/${binding.id}/revoke`, {
        method: "POST",
        headers: { Authorization: `Bearer ${adminToken}` }
      });
      const accRes = await jsonFetch(`${url}/manage/accounts/sq-disable`, {
        method: "PATCH",
        headers: { Authorization: `Bearer ${adminToken}` },
        body: { status: "disabled" }
      });
      assert.ok(bindRes.status >= 500);
      assert.ok(accRes.status >= 500);
    } finally {
      restore();
    }
    assert.ok(!(await store.bindings.get(binding.id)).revokedAt, "binding must stay unrevoked");
    assert.equal((await store.accounts.get("sq-disable")).status, "active", "account must stay active");
    assert.ok(!(await store.authorTokens.getById(issued.id)).revokedAt, "token must stay unrevoked");
  });

  test("rollback pointer change is rolled back when audit fails (parity)", async () => {
    await store.apis.upsert({ id: "sq-rb-api", name: "RB", activeReleaseNo: 2 });
    await store.releases.create({
      apiId: "sq-rb-api",
      releaseNo: 1,
      candidateId: "c1",
      definitionHash: "h1",
      activatedBy: "sqlite-admin",
      definition: { api: { name: "RB", path: "/rb", method: "GET" }, sql: "SELECT 1;", fields: [], params: [] },
      analysis: { isReadOnly: true },
      approvals: []
    });
    await store.releases.create({
      apiId: "sq-rb-api",
      releaseNo: 2,
      candidateId: "c2",
      definitionHash: "h2",
      activatedBy: "sqlite-admin",
      definition: { api: { name: "RB", path: "/rb", method: "GET" }, sql: "SELECT 2;", fields: [], params: [] },
      analysis: { isReadOnly: true },
      approvals: []
    });

    const restore = failingAudit(store);
    try {
      const res = await jsonFetch(`${url}/manage/apis/sq-rb-api/rollback`, {
        method: "POST",
        headers: { Authorization: `Bearer ${adminToken}` },
        body: { toReleaseNo: 1 }
      });
      assert.ok(res.status >= 500);
    } finally {
      restore();
    }
    assert.equal((await store.apis.get("sq-rb-api")).activeReleaseNo, 2, "pointer must stay at release 2");
    assert.equal((await store.activations.list("sq-rb-api")).length, 0, "no activation history");
  });

  test("commit failure returns 5xx and leaves no data behind", async () => {
    const originalExec = store.db.exec.bind(store.db);
    store.db.exec = (sql) => {
      if (/^\s*COMMIT/i.test(String(sql))) {
        throw new Error("disk I/O error during COMMIT");
      }
      return originalExec(sql);
    };
    try {
      const res = await jsonFetch(`${url}/manage/consumers`, {
        method: "POST",
        headers: { Authorization: `Bearer ${adminToken}` },
        body: { id: "commit-fail-consumer", name: "Commit Fail" }
      });
      assert.ok(res.status >= 500, `expected 5xx on commit failure, got ${res.status}`);
    } finally {
      store.db.exec = originalExec;
    }
    assert.equal(await store.consumers.get("commit-fail-consumer"), null, "no data may persist after commit failure");
  });
});

describe("S03 nested input isolation", () => {
  test("deepClone keeps a JSON __proto__ key as an own property without pollution", () => {
    const source = JSON.parse('{"__proto__":{"forged":true},"name":"x"}');
    const clone = deepClone(source);
    assert.equal(Object.prototype.hasOwnProperty.call(clone, "__proto__"), true, "field must not be dropped");
    assert.equal(clone.__proto__.forged, true, "own __proto__ value must be preserved");
    assert.equal(Object.prototype.hasOwnProperty.call(clone, "forged"), false);
    assert.equal({}.forged, undefined, "Object.prototype must not be polluted");
    assert.equal(Object.getPrototypeOf(clone), Object.prototype, "clone must stay a plain object");
    assert.equal(clone.name, "x");
  });

  test("memory store deep-copies nested write input", async () => {
    const store = createMemoryStore();
    const roles = ["reviewer"];
    await store.accounts.create({ id: "alias", roles });
    roles.push("platform-admin");
    assert.deepEqual(
      (await store.accounts.get("alias")).roles,
      ["reviewer"],
      "stored roles must not alias the caller's array"
    );
  });

  test("memory store snapshots queued input at call time", async () => {
    const store = createMemoryStore();
    let signalStarted;
    const started = new Promise((resolve) => {
      signalStarted = resolve;
    });
    let release;
    const gate = new Promise((resolve) => {
      release = resolve;
    });
    const tx = store.transaction(async () => {
      signalStarted();
      await gate;
    });
    await started;

    const queuedRoles = ["reviewer"];
    const queued = store.accounts.create({ id: "queued", roles: queuedRoles });
    queuedRoles.push("platform-admin");
    release();
    await tx;
    await queued;
    assert.deepEqual(
      (await store.accounts.get("queued")).roles,
      ["reviewer"],
      "queued write must use the arguments as they were at call time"
    );
  });

  test("sqlite store snapshots nested write input", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "dataapi-s03-sqlite-"));
    const store = createSqliteStore(path.join(tmp, "s03.sqlite"));
    try {
      const roles = ["reviewer"];
      await store.accounts.create({ id: "alias-sq", roles });
      roles.push("platform-admin");
      assert.deepEqual((await store.accounts.get("alias-sq")).roles, ["reviewer"]);

      const patch = { team: "alpha", meta: { tags: ["x"] } };
      await store.accounts.create({ id: "patch-sq", roles: ["developer-owner"], team: "beta" });
      await store.accounts.update("patch-sq", patch);
      patch.team = "gamma";
      patch.meta.tags.push("y");
      assert.equal((await store.accounts.get("patch-sq")).team, "alpha");
    } finally {
      await store.close();
      removeDirWithRetry(tmp);
    }
  });
});

describe("S01 service concurrency boundaries", () => {
  const adminActor = { id: "root-admin", roles: [ROLES.PLATFORM_ADMIN], team: "platform" };

  async function freshServer() {
    const srv = createStudioServer({ ephemeral: true, allowedHosts: ["127.0.0.1", "localhost"] });
    await srv.identity.bootstrapAdmin({ id: "root-admin" });
    return srv;
  }

  test("concurrent activate of the same candidate only succeeds once (memory)", async () => {
    const srv = await freshServer();
    try {
      const candidateId = await seedActivation(srv, { apiId: "race-api", dsId: "race-ds" });
      const results = await Promise.allSettled([
        srv.publication.activate({ candidateId, actor: adminActor }),
        srv.publication.activate({ candidateId, actor: adminActor })
      ]);
      const fulfilled = results.filter((r) => r.status === "fulfilled");
      assert.equal(fulfilled.length, 1, "exactly one activation may succeed");
      assert.equal((await srv.store.releases.list("race-api")).length, 1, "one release only");
      assert.equal((await srv.store.activations.list("race-api")).length, 1, "one activation event only");
      const audits = await srv.store.auditEvents.list({ action: "candidate.activate" });
      assert.equal(audits.length, 1, "one activation audit only");
    } finally {
      await srv.close();
    }
  });

  test("concurrent propose of the same definition creates one candidate (memory)", async () => {
    const srv = await freshServer();
    try {
      await srv.store.datasources.create({
        id: "tx-ds",
        name: "Dup DS",
        dialect: "postgresql",
        status: "connected",
        connection: { host: "127.0.0.1", port: 5432, database: "testdb" }
      });
      const definition = definitionFor("dup-api", { path: "/dup" });
      const results = await Promise.all([
        srv.publication.propose({ apiId: "dup-api", definition, proposedBy: { id: "author-1", roles: [ROLES.DEVELOPER_OWNER], team: "team-a" } }),
        srv.publication.propose({ apiId: "dup-api", definition, proposedBy: { id: "author-1", roles: [ROLES.DEVELOPER_OWNER], team: "team-a" } })
      ]);
      const candidates = await srv.store.candidates.list({ apiId: "dup-api" });
      assert.equal(candidates.length, 1, "only one candidate may exist for the same definition hash");
      assert.equal(results.filter((r) => r.isIdempotent).length, 1, "one call must be idempotent");
    } finally {
      await srv.close();
    }
  });

  test("concurrent activation of two APIs sharing a route only succeeds once (memory)", async () => {
    const srv = await freshServer();
    try {
      const candA = await seedActivation(srv, {
        apiId: "route-a",
        dsId: "route-ds",
        definition: definitionFor("route-a", { path: "/shared/route" })
      });
      const candB = await seedActivation(srv, {
        apiId: "route-b",
        dsId: "route-ds",
        definition: definitionFor("route-b", { path: "/shared/route", sql: "SELECT id, name FROM tx_table WHERE id = 1;" })
      });
      const results = await Promise.allSettled([
        srv.publication.activate({ candidateId: candA, actor: adminActor }),
        srv.publication.activate({ candidateId: candB, actor: adminActor })
      ]);
      const fulfilled = results.filter((r) => r.status === "fulfilled");
      assert.equal(fulfilled.length, 1, "only one route may be published");
      const rejected = results.find((r) => r.status === "rejected");
      assert.equal(rejected.reason.code, CODES.SQLAPI_ROUTE_CONFLICT);
    } finally {
      await srv.close();
    }
  });

  test("release numbers use history max + 1 and never reuse a number after rollback", async () => {
    const srv = await freshServer();
    try {
      const dsId = "num-ds";
      await srv.store.datasources.create({
        id: dsId,
        name: "Num DS",
        dialect: "postgresql",
        status: "connected",
        connection: { host: "127.0.0.1", port: 5432, database: "testdb" }
      });
      const publish = async (sql) => {
        const def = definitionFor("num-api", { path: "/num", sql });
        def.api.dataSource = dsId;
        const proposed = await srv.publication.propose({
          apiId: "num-api",
          definition: def,
          proposedBy: { id: "author-1", roles: [ROLES.DEVELOPER_OWNER], team: "team-a" }
        });
        await srv.publication.approve({
          candidateId: proposed.candidate.id,
          reviewer: { id: "reviewer-1", roles: [ROLES.REVIEWER, ROLES.PLATFORM_ADMIN] },
          decision: "approve"
        });
        return srv.publication.activate({ candidateId: proposed.candidate.id, actor: adminActor });
      };

      assert.equal((await publish("SELECT id, name FROM tx_table;")).releaseNo, 1);
      assert.equal((await publish("SELECT id, name FROM tx_table WHERE id = 1;")).releaseNo, 2);
      await srv.publication.rollback({ apiId: "num-api", toReleaseNo: 1, actor: adminActor });
      const third = await publish("SELECT id, name FROM tx_table WHERE id = 2;");
      assert.equal(third.releaseNo, 3, "release number must come from history, not the active pointer");
      const history = await srv.store.releases.list("num-api");
      assert.deepEqual(history.map((r) => r.releaseNo).sort(), [1, 2, 3]);

      await assert.rejects(
        () =>
          srv.store.releases.create({
            apiId: "num-api",
            releaseNo: 1,
            candidateId: "dup",
            definitionHash: "dup",
            definition: { api: { name: "dup", path: "/dup", method: "GET" }, sql: "SELECT 1;", fields: [], params: [] }
          }),
        /already exists|append-only/i
      );
    } finally {
      await srv.close();
    }
  });

  test("concurrent activate of the same candidate only succeeds once (sqlite)", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "dataapi-race-sqlite-"));
    const sqliteStore = createSqliteStore(path.join(tmp, "race.sqlite"));
    const srv = createStudioServer({ store: sqliteStore, allowedHosts: ["127.0.0.1", "localhost"] });
    try {
      await srv.identity.bootstrapAdmin({ id: "root-admin" });
      const candidateId = await seedActivation(srv, { apiId: "race-sql-api", dsId: "race-sql-ds" });
      const results = await Promise.allSettled([
        srv.publication.activate({ candidateId, actor: adminActor }),
        srv.publication.activate({ candidateId, actor: adminActor })
      ]);
      assert.equal(results.filter((r) => r.status === "fulfilled").length, 1);
      assert.equal((await sqliteStore.releases.list("race-sql-api")).length, 1);
      assert.equal((await sqliteStore.activations.list("race-sql-api")).length, 1);
    } finally {
      await srv.close();
      await sqliteStore.close();
      removeDirWithRetry(tmp);
    }
  });

  test("S02: duplicate account, duplicate datasource, and double token revoke are rejected", async () => {
    const srv = await freshServer();
    try {
      await srv.identity.createAccount({ id: "dup-account", name: "Dup", roles: [ROLES.DEVELOPER_OWNER], team: "t" });
      await assert.rejects(
        () => srv.identity.createAccount({ id: "dup-account", name: "Dup 2", roles: [ROLES.DEVELOPER_OWNER], team: "t" }),
        /already exists/i
      );

      const issued = await srv.identity.issueAuthorToken({ accountId: "dup-account", name: "T" });
      const revocations = await Promise.all([
        srv.identity.revokeAuthorToken(issued.id),
        srv.identity.revokeAuthorToken(issued.id)
      ]);
      assert.equal(revocations.filter(Boolean).length, 1, "a token may only be revoked once");

      await srv.datasources.register({
        id: "dup-ds-1",
        name: "Dup DS 1",
        dialect: "postgresql",
        connection: { host: "127.0.0.1", database: "testdb" },
        actor: adminActor
      });
      await assert.rejects(
        () =>
          srv.datasources.register({
            id: "dup-ds-1",
            name: "Dup DS 2",
            dialect: "postgresql",
            connection: { host: "127.0.0.1", database: "testdb" },
            actor: adminActor
          }),
        /already exists/i
      );
    } finally {
      await srv.close();
    }
  });
});

describe("S04 / R08 resource scope", () => {
  async function scopedServer() {
    const srv = createStudioServer({ ephemeral: true, allowedHosts: ["127.0.0.1", "localhost"] });
    const { url } = await srv.listen(0, "127.0.0.1");
    await srv.store.datasources.create({
      id: "scoped-ds",
      name: "Scoped DS",
      dialect: "postgresql",
      status: "connected",
      connection: { host: "127.0.0.1", port: 5432, database: "testdb" }
    });
    return { srv, url };
  }

  async function accountToken(srv, id, team, roles) {
    await srv.identity.createAccount({ id, name: id, roles, team });
    return (await srv.identity.issueAuthorToken({ accountId: id, name: `${id}-token` })).rawToken;
  }

  function scopedDefinition(apiId, team) {
    return {
      api: {
        id: apiId,
        name: `API ${apiId}`,
        description: "Scoped API",
        path: `/${apiId}`,
        method: "GET",
        operation: "SELECT",
        dataSource: "scoped-ds",
        limits: { maxRows: 10, timeoutMs: 1000 }
      },
      sql: "SELECT id, name FROM scoped_table;",
      params: [],
      fields: [
        { name: "id", type: "INTEGER", permission: "Allowed" },
        { name: "name", type: "TEXT", permission: "Allowed" }
      ]
    };
  }

  test("S04: two teams racing to create the same API id - only one wins, with audit", async () => {
    const { srv, url } = await scopedServer();
    try {
      const tokenA = await accountToken(srv, "team-a-dev", "team-a", [ROLES.DEVELOPER_OWNER]);
      const tokenB = await accountToken(srv, "team-b-dev", "team-b", [ROLES.DEVELOPER_OWNER]);

      const [resA, resB] = await Promise.all([
        jsonFetch(`${url}/manage/apis/race-owner/candidates`, {
          method: "POST",
          headers: { Authorization: `Bearer ${tokenA}` },
          body: { definition: scopedDefinition("race-owner", "team-a") }
        }),
        jsonFetch(`${url}/manage/apis/race-owner/candidates`, {
          method: "POST",
          headers: { Authorization: `Bearer ${tokenB}` },
          body: { definition: scopedDefinition("race-owner", "team-b") }
        })
      ]);

      const statuses = [resA.status, resB.status].sort();
      assert.deepEqual(statuses, [200, 403], `expected one winner and one 403, got ${statuses}`);

      const candidates = await srv.store.candidates.list({ apiId: "race-owner" });
      assert.equal(candidates.length, 1, "only one candidate may be created");

      const api = await srv.store.apis.get("race-owner");
      const creatorAudits = await srv.store.auditEvents.list({ action: "api.create", targetId: "race-owner" });
      assert.equal(creatorAudits.length, 1, "exactly one api.create audit may exist");

      const losingTeam = resA.status === 403 ? "team-a" : "team-b";
      assert.notEqual(api.ownerTeam, losingTeam, "the losing team must not own the API");
      const candidateAudits = await srv.store.auditEvents.list({ action: "candidate.propose" });
      assert.equal(candidateAudits.length, 1, "the losing request must not leave an audit event");
    } finally {
      await srv.close();
    }
  });

  test("R08: reviewer can read and approve only their own team's candidates", async () => {
    const { srv, url } = await scopedServer();
    try {
      const devToken = await accountToken(srv, "team-b-owner", "team-b", [ROLES.DEVELOPER_OWNER]);
      const reviewerB = await accountToken(srv, "team-b-reviewer", "team-b", [ROLES.REVIEWER]);
      const reviewerA = await accountToken(srv, "team-a-reviewer", "team-a", [ROLES.REVIEWER]);

      const proposeRes = await jsonFetch(`${url}/manage/apis/team-b-api/candidates`, {
        method: "POST",
        headers: { Authorization: `Bearer ${devToken}` },
        body: { definition: scopedDefinition("team-b-api", "team-b") }
      });
      assert.equal(proposeRes.status, 200, proposeRes.text);
      const candidateId = proposeRes.body.candidate.id;
      assert.equal(proposeRes.body.candidate.state, "Ready", "candidate must be reviewable");

      // Cross-team reviewer: cannot read, cannot approve, and leaves no approval behind.
      const crossList = await jsonFetch(`${url}/manage/candidates`, {
        headers: { Authorization: `Bearer ${reviewerA}` }
      });
      assert.equal(crossList.status, 200);
      assert.equal(crossList.body.some((c) => c.apiId === "team-b-api"), false, "cross-team candidate must be invisible");

      const crossGet = await jsonFetch(`${url}/manage/candidates/${candidateId}`, {
        headers: { Authorization: `Bearer ${reviewerA}` }
      });
      assert.equal(crossGet.status, 403);

      const crossApprove = await jsonFetch(`${url}/manage/candidates/${candidateId}/approve`, {
        method: "POST",
        headers: { Authorization: `Bearer ${reviewerA}` },
        body: { comment: "should not work" }
      });
      assert.equal(crossApprove.status, 403, "cross-team approve must be rejected");

      const crossChanges = await jsonFetch(`${url}/manage/candidates/${candidateId}/request-changes`, {
        method: "POST",
        headers: { Authorization: `Bearer ${reviewerA}` },
        body: { comment: "should not work" }
      });
      assert.equal(crossChanges.status, 403, "cross-team request-changes must be rejected");

      const approvalsAfter = await srv.store.approvals.listForCandidate(candidateId);
      assert.equal(approvalsAfter.length, 0, "rejected reviews must not persist an approval");

      // Same-team reviewer: can read, then approve.
      const ownGet = await jsonFetch(`${url}/manage/candidates/${candidateId}`, {
        headers: { Authorization: `Bearer ${reviewerB}` }
      });
      assert.equal(ownGet.status, 200, ownGet.text);

      const ownApprove = await jsonFetch(`${url}/manage/candidates/${candidateId}/approve`, {
        method: "POST",
        headers: { Authorization: `Bearer ${reviewerB}` },
        body: { comment: "looks good" }
      });
      assert.equal(ownApprove.status, 200, ownApprove.text);
      assert.equal((await srv.store.approvals.listForCandidate(candidateId)).length, 1);

      // Reviewers must not gain publish or debug rights.
      const activateRes = await jsonFetch(`${url}/manage/candidates/${candidateId}/activate`, {
        method: "POST",
        headers: { Authorization: `Bearer ${reviewerB}` }
      });
      assert.equal(activateRes.status, 403, "reviewer must not activate");

      const debugRes = await jsonFetch(`${url}/manage/apis/team-b-api/debug`, {
        method: "POST",
        headers: { Authorization: `Bearer ${reviewerB}` },
        body: {}
      });
      assert.equal(debugRes.status, 403, "reviewer must not use debug");
    } finally {
      await srv.close();
    }
  });
});
