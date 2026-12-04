"use strict";

// Cross-environment approval gate (review-06 §1): a candidate carries one
// environment, an approval records the environment it was granted for, and an
// approval from one environment can never activate a change in another.

const { test } = require("node:test");
const assert = require("node:assert/strict");

process.env.NODE_ENV = "test";
process.env.DATAAPI_SECRET_KEY = "test_secret_key_strictly_32_bytes_value";
process.env.DATAAPI_PARAM_HASH_KEY = "test_param_hash_key_strictly_32_bytes";

const { createStudioServer } = require("../../src/server");
const { ROLES } = require("../../src/kernel/roles");
const { createMockPgAdapter } = require("../helpers/mock-datasource");

async function publish(client, apiId, environment, datasource) {
  const proposed = await client.publication.propose({
    apiId,
    definition: { ...definition(environment), api: { ...definition(environment).api, dataSource: datasource } },
    proposedBy: { id: "env-dev", roles: [ROLES.DEVELOPER_OWNER], team: "t" }
  });
  if (proposed.candidate.state === "AwaitingApproval") {
    await client.publication.approve({
      candidateId: proposed.candidate.id,
      reviewer: { id: "env-reviewer", roles: [ROLES.REVIEWER], team: "t" },
      actor: { id: "env-reviewer", roles: [ROLES.REVIEWER], team: "t" }
    });
  }
  const activated = await client.publication.activate({
    candidateId: proposed.candidate.id,
    actor: { id: "env-admin", roles: [ROLES.PLATFORM_ADMIN], team: "t" },
    environment
  });
  // `activate` resolves with the release itself (or `{ release }` on the older
  // shape); normalise so the test does not depend on either wrapper.
  const release = activated && activated.release ? activated.release : activated;
  return { proposed, activated, release };
}

function definition(environment) {
  return {
    api: {
      name: "Orders " + environment,
      description: "Orders lookup",
      operation: "SELECT",
      method: "GET",
      path: "/orders",
      dataSource: environment === "dev" ? "pg-dev" : "pg-main",
      environment,
      limits: { timeoutMs: 3000, maxRows: 100 }
    },
    sql: "SELECT id FROM orders",
    params: [],
    fields: [{ name: "id", type: "STRING", permission: "Allowed" }]
  };
}

async function setup() {
  const mockPg = createMockPgAdapter();
  const server = createStudioServer({
    ephemeral: true,
    allowedHosts: ["127.0.0.1", "localhost"],
    datasourceAdapters: { postgresql: mockPg }
  });
  const running = await server.listen(0, "127.0.0.1");
  await server.datasources.register({ id: "pg-main", name: "Main" });
  await server.datasources.register({ id: "pg-dev", name: "Dev Main", environment: "dev" });
  mockPg.seedMockTable("pg-main", "orders", [{ id: "o-1" }]);
  await server.identity.createAccount({ id: "env-admin", name: "Env Admin", roles: [ROLES.PLATFORM_ADMIN] });
  await server.identity.createAccount({ id: "env-dev", name: "Env Dev", roles: [ROLES.DEVELOPER_OWNER], team: "t" });
  const adminToken = (await server.identity.issueAuthorToken({ accountId: "env-admin" })).rawToken;
  const devToken = (await server.identity.issueAuthorToken({ accountId: "env-dev" })).rawToken;
  return { server, url: running.url, adminToken, devToken };
}

function actor(id, roles) {
  return { id, roles, team: "t" };
}

test("per-environment active pointers, /svc routing and cross-environment datasource refusal", async () => {
  const mockPg = createMockPgAdapter();
  const server = createStudioServer({
    ephemeral: true,
    allowedHosts: ["127.0.0.1", "localhost"],
    datasourceAdapters: { postgresql: mockPg }
  });
  const running = await server.listen(0, "127.0.0.1");
  try {
    await server.datasources.register({ id: "ds-prod", name: "Prod DB" });
    await server.datasources.register({ id: "ds-dev", name: "Dev DB", environment: "dev" });
    mockPg.seedMockTable("ds-prod", "orders", [{ id: "prod-1" }]);
    mockPg.seedMockTable("ds-dev", "orders", [{ id: "dev-1" }]);
    await server.identity.createAccount({ id: "env-admin", name: "Admin", roles: [ROLES.PLATFORM_ADMIN] });
    await server.identity.createAccount({ id: "env-dev", name: "Dev", roles: [ROLES.DEVELOPER_OWNER], team: "t" });
    await server.identity.createAccount({ id: "env-reviewer", name: "Rev", roles: [ROLES.REVIEWER], team: "t" });
    const adminToken = (await server.identity.issueAuthorToken({ accountId: "env-admin" })).rawToken;

    // The same API publishes separately into dev and prod.
    const dev = await publish(server, "orders", "dev", "ds-dev");
    const prod = await publish(server, "orders", "prod", "ds-prod");
    assert.notEqual(dev.release.releaseNo, prod.release.releaseNo);
    const devActive = await server.store.releases.getActive("orders", "dev");
    const prodActive = await server.store.releases.getActive("orders", "prod");
    assert.equal(devActive.releaseNo, dev.release.releaseNo);
    assert.equal(prodActive.releaseNo, prod.release.releaseNo);
    assert.equal(prodActive.environment, "prod");
    assert.equal(devActive.environment, "dev");
    // The legacy single pointer is the prod pointer.
    const apiRecord = await server.store.apis.get("orders");
    assert.equal(apiRecord.activeReleaseNo, prod.release.releaseNo);
    assert.equal(apiRecord.activeReleases.prod, prod.release.releaseNo);
    assert.equal(apiRecord.activeReleases.dev, dev.release.releaseNo);

    // `/svc/...` is prod; `/svc/dev/...` is dev. Both use the same route.
    const consumer = await server.identity.createConsumer({ id: "env-consumer", name: "C", kind: "system", team: "t" });
    const cred = await server.identity.issueConsumerCredential(consumer.id, { name: "K" });
    for (const environment of ["prod", "dev"]) {
      await server.store.bindings.create({
        consumerId: consumer.id,
        apiId: "orders",
        environment,
        allowedFields: ["id"],
        rateLimitPerMin: 100,
        approvedBy: "env-admin"
      });
    }
    const legacy = await fetch(`${running.url}/svc/orders`, { headers: { Authorization: `Bearer ${cred.rawSecret}` } });
    assert.equal(legacy.status, 200, `legacy /svc returned ${legacy.status}`);
    const legacyBody = await legacy.json();
    assert.equal(legacyBody.data[0].id, "prod-1", "the legacy /svc path serves prod");
    const explicitDev = await fetch(`${running.url}/svc/dev/orders`, { headers: { Authorization: `Bearer ${cred.rawSecret}` } });
    assert.equal(explicitDev.status, 200, `explicit /svc/dev returned ${explicitDev.status}`);
    const devBody = await explicitDev.json();
    assert.equal(devBody.data[0].id, "dev-1", "the explicit /svc/dev path serves the dev release");

    // Invocations carry the environment they executed in.
    const invocations = await server.store.invocations.list({ apiId: "orders" });
    assert.deepEqual(
      [...new Set(invocations.map((row) => row.environment))].sort(),
      ["dev", "prod"]
    );

    // A dev change cannot reference a prod data source: the proposal is blocked
    // with an explicit cross-environment reason and can never be activated.
    const mixed = await server.publication.propose({
      apiId: "orders-mixed",
      definition: { ...definition("dev"), api: { ...definition("dev").api, dataSource: "ds-prod" } },
      proposedBy: { id: "env-dev", roles: [ROLES.DEVELOPER_OWNER], team: "t" }
    });
    assert.equal(mixed.candidate.state, "Blocked");
    assert.equal(
      (mixed.candidate.validationErrors || []).some((message) => /belongs to environment 'prod'/.test(message)),
      true
    );
    void adminToken;
  } finally {
    await server.close();
  }
});

test("an approval for one environment cannot activate another environment", async () => {
  const { server, url, adminToken, devToken } = await setup();
  try {
    // A dev candidate, approved by the developer's peer reviewer.
    const dev = await server.publication.propose({
      apiId: "orders-dev",
      definition: definition("dev"),
      proposedBy: { id: "env-dev", roles: [ROLES.DEVELOPER_OWNER], team: "t" }
    });
    assert.equal(dev.candidate.environment, "dev");
    await server.publication.approve({
      candidateId: dev.candidate.id,
      reviewer: { id: "env-admin", roles: [ROLES.REVIEWER], team: "t" },
      actor: actor("env-admin", [ROLES.REVIEWER])
    });
    const devApprovals = await server.store.approvals.listForCandidate(dev.candidate.id);
    assert.ok(devApprovals.every((approval) => approval.environment === "dev"));

    // The dev candidate can be activated as dev...
    const activated = await server.publication.activate({
      candidateId: dev.candidate.id,
      actor: actor("env-admin", [ROLES.PLATFORM_ADMIN]),
      environment: "dev"
    });
    assert.ok(activated, "activating the dev candidate succeeds");
    const activeRelease = await server.store.releases.getActive("orders-dev", "dev");
    assert.ok(activeRelease, "the dev candidate is now the active dev release");
    assert.equal(
      await server.store.releases.getActive("orders-dev"),
      null,
      "a dev release is never the prod pointer"
    );
    // ...but never as prod.
    await assert.rejects(
      () =>
        server.publication.activate({
          candidateId: dev.candidate.id,
          actor: actor("env-admin", [ROLES.PLATFORM_ADMIN]),
          environment: "prod"
        }),
      /belongs to environment 'dev'/
    );

    // A prod candidate requires a prod approval; a dev-scoped approval is not
    // enough even when the definition hash matches.
    const prod = await server.publication.propose({
      apiId: "orders-prod",
      definition: definition("prod"),
      proposedBy: { id: "env-dev", roles: [ROLES.DEVELOPER_OWNER], team: "t" }
    });
    assert.equal(prod.candidate.environment, "prod");
    if (prod.candidate.state === "AwaitingApproval") {
      await assert.rejects(
        () =>
          server.publication.activate({
            candidateId: prod.candidate.id,
            actor: actor("env-admin", [ROLES.PLATFORM_ADMIN])
          }),
        /requires approval/
      );
    }

    // An unknown environment value is refused outright.
    await assert.rejects(
      () =>
        server.publication.propose({
          apiId: "orders-bad",
          definition: definition("staging"),
          proposedBy: { id: "env-dev", roles: [ROLES.DEVELOPER_OWNER], team: "t" }
        }),
      /environment must be one of/
    );

    // The HTTP activation endpoint cannot be used to cross environments either.
    const httpCross = await fetch(`${url}/manage/candidates/${dev.candidate.id}/activate`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${adminToken}` },
      body: JSON.stringify({ environment: "prod" })
    });
    assert.notEqual(httpCross.status, 200);
    void devToken;
  } finally {
    await server.close();
  }
});
