"use strict";

// review-08 §4: the change view a reviewer reads must compare a candidate with
// the release it was proposed from — not with the candidate itself, and not with
// whatever release happened to become active afterwards.
//
// The candidate records that release in `baseReleaseNo`, and its base is what
// the server hands the workbench: a candidate proposed from release 1 stays
// comparable with release 1 even once release 2 is active (and the candidate is
// stale), because comparing it with release 2 would report a change set that
// belongs to neither.

const { test } = require("node:test");
const assert = require("node:assert/strict");

process.env.NODE_ENV = "test";
process.env.DATAAPI_SECRET_KEY = "test_secret_key_strictly_32_bytes_value";
process.env.DATAAPI_PARAM_HASH_KEY = "test_param_hash_key_strictly_32_bytes";

const { createStudioServer } = require("../../src/server");
const { ROLES } = require("../../src/kernel/roles");

const ADMIN = { id: "admin-root", roles: [ROLES.PLATFORM_ADMIN], team: "team-a" };
const PROPOSER = { id: "admin-root", roles: [ROLES.PLATFORM_ADMIN], team: "team-a" };

async function jsonFetch(url, options = {}) {
  const headers = { ...(options.headers || {}) };
  let body = options.body;
  if (body && typeof body === "object") {
    headers["Content-Type"] = "application/json";
    body = JSON.stringify(body);
  }
  const res = await fetch(url, { ...options, headers, body });
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    json = null;
  }
  return { status: res.status, body: json, text };
}

function definition(options = {}) {
  return {
    api: {
      id: "orders-api",
      name: "Orders",
      description: "Orders for one customer",
      operation: "SELECT",
      method: "GET",
      path: "/orders",
      dataSource: "default",
      environment: "prod",
      limits: { timeoutMs: 1000, maxRows: 10 },
      ...(options.api || {})
    },
    sql: options.sql || "SELECT id FROM orders",
    params: options.params || [],
    fields: options.fields || [{ name: "id", type: "INTEGER", permission: "Allowed" }]
  };
}

async function setup() {
  const server = createStudioServer({ ephemeral: true, allowedHosts: ["127.0.0.1", "localhost"] });
  const running = await server.listen(0, "127.0.0.1");
  const boot = await server.identity.bootstrapAdmin({ id: "admin-root", name: "Platform Admin" });
  // Without a registered data source the proposal is Blocked, and a Blocked
  // candidate is not one the workbench offers for review — the base release is
  // only meaningful for a candidate a reviewer can actually open.
  await server.store.datasources.create({
    id: "default",
    name: "Default",
    dialect: "postgresql",
    status: "connected",
    environment: "prod",
    connection: { host: "127.0.0.1", port: 5432, database: "testdb" }
  });
  return { server, url: running.url, token: boot.rawToken };
}

async function publish(server, apiId, releaseNo, def, hash) {
  await server.store.releases.create({
    apiId,
    releaseNo,
    definition: def,
    definitionHash: hash,
    environment: "prod"
  });
  const api = (await server.store.apis.get(apiId)) || {};
  await server.store.apis.upsert({
    ...api,
    id: apiId,
    activeReleaseNo: releaseNo,
    activeReleases: { ...(api.activeReleases || {}), prod: releaseNo }
  });
}

async function readApi(url, token, apiId) {
  const res = await jsonFetch(`${url}/manage/apis/${apiId}`, { headers: { Authorization: `Bearer ${token}` } });
  assert.equal(res.status, 200, res.text);
  return res.body;
}

test("a candidate's base is the release it was proposed from, not the newer active one", async () => {
  const { server, url, token } = await setup();
  try {
    await server.store.apis.upsert({ id: "orders-api", name: "Orders", ownerTeam: "team-a" });
    await publish(server, "orders-api", 1, definition(), "sha256:base-1");

    // Proposed against release 1, so that is its recorded base.
    const proposed = await server.publication.propose({
      apiId: "orders-api",
      definition: definition({
        sql: "SELECT id, total FROM orders",
        fields: [
          { name: "id", type: "INTEGER", permission: "Allowed" },
          { name: "total", type: "NUMERIC", permission: "Allowed" }
        ]
      }),
      proposedBy: PROPOSER,
      actor: PROPOSER
    });
    assert.equal(proposed.candidate.baseReleaseNo, 1);
    assert.equal(
      ["Ready", "AwaitingApproval"].includes(proposed.candidate.state),
      true,
      `the candidate is one a reviewer will open, not '${proposed.candidate.state}'`
    );

    // Release 2 goes live: the candidate is now stale, but its base is still 1.
    await publish(server, "orders-api", 2, definition({ sql: "SELECT id FROM orders WHERE id > 0" }), "sha256:base-2");

    const body = await readApi(url, token, "orders-api");
    assert.equal(body.activeRelease.releaseNo, 2, "the deployment has moved on");
    assert.deepEqual(
      body.baseReleases.map((release) => release.releaseNo),
      [1],
      "the candidate is compared with the release it was proposed from"
    );
    assert.equal(body.baseReleases[0].definitionHash, "sha256:base-1");
    assert.equal(
      body.baseReleases[0].definition.sql,
      "SELECT id FROM orders",
      "the base carries the definition that was live when the candidate was proposed"
    );
    assert.equal(
      body.baseReleases[0].definition.fields.length,
      1,
      "the base is the one-field release, so the added field is a real change"
    );
  } finally {
    await server.close();
  }
});

test("only the bases the open candidates name are returned, deduplicated and bounded", async () => {
  const { server, url, token } = await setup();
  try {
    await server.store.apis.upsert({ id: "orders-api", name: "Orders", ownerTeam: "team-a" });
    await publish(server, "orders-api", 1, definition(), "sha256:base-1");

    // Candidate A: base 1.
    await server.publication.propose({
      apiId: "orders-api",
      definition: definition({
        sql: "SELECT id, total FROM orders",
        fields: [
          { name: "id", type: "INTEGER", permission: "Allowed" },
          { name: "total", type: "NUMERIC", permission: "Allowed" }
        ]
      }),
      proposedBy: PROPOSER,
      actor: PROPOSER
    });
    await publish(server, "orders-api", 2, definition({ sql: "SELECT id FROM orders LIMIT 5" }), "sha256:base-2");
    // Candidates B and C: both base 2, as two different changes from one base.
    await server.publication.propose({
      apiId: "orders-api",
      definition: definition({
        sql: "SELECT id, total, region FROM orders",
        fields: [
          { name: "id", type: "INTEGER", permission: "Allowed" },
          { name: "total", type: "NUMERIC", permission: "Allowed" },
          { name: "region", type: "TEXT", permission: "Allowed" }
        ]
      }),
      proposedBy: PROPOSER,
      actor: PROPOSER
    });
    await server.publication.propose({
      apiId: "orders-api",
      definition: definition({
        sql: "SELECT id, total FROM orders WHERE region = :region",
        params: [{ name: "region", type: "TEXT", required: false, source: "query" }],
        fields: [
          { name: "id", type: "INTEGER", permission: "Allowed" },
          { name: "total", type: "NUMERIC", permission: "Allowed" }
        ]
      }),
      proposedBy: PROPOSER,
      actor: PROPOSER
    });
    // Releases 3 and 4 are never a candidate's base and must not be shipped.
    await publish(server, "orders-api", 3, definition({ sql: "SELECT 1" }), "sha256:base-3");
    await publish(server, "orders-api", 4, definition({ sql: "SELECT 2" }), "sha256:base-4");

    const body = await readApi(url, token, "orders-api");
    assert.deepEqual(body.baseReleases.map((release) => release.releaseNo), [1, 2]);
    assert.equal(body.candidates.length, 3);
    for (const release of body.baseReleases) {
      const referenced = body.candidates.some((candidate) => candidate.baseReleaseNo === release.releaseNo);
      assert.equal(referenced, true, `release ${release.releaseNo} is returned because a candidate names it`);
    }
  } finally {
    await server.close();
  }
});

test("a candidate proposed with nothing active brings no base, so no comparison is claimed", async () => {
  const { server, url, token } = await setup();
  try {
    const proposed = await server.publication.propose({
      apiId: "fresh-api",
      definition: definition({ api: { id: "fresh-api", name: "Fresh", path: "/fresh" } }),
      proposedBy: PROPOSER,
      actor: PROPOSER
    });
    assert.equal(proposed.candidate.baseReleaseNo, 0);

    const body = await readApi(url, token, "fresh-api");
    assert.equal(body.activeRelease, null);
    assert.deepEqual(body.baseReleases, [], "there is no previous release to compare with");
  } finally {
    await server.close();
  }
});
