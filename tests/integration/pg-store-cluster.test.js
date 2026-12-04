"use strict";

// Two real server instances sharing one PostgreSQL schema (ADR-0026, G1):
//   - instance A publishes a release, instance B reads it and serves a consumer
//     invocation against a real data source,
//   - two candidates activated concurrently on different instances produce one
//     release and one 409,
//   - a management transaction whose audit write fails leaves no change visible
//     to the other instance.

process.env.NODE_ENV = "test";
process.env.DATAAPI_SECRET_KEY = process.env.DATAAPI_SECRET_KEY || "dataapi-integration-test-secret-key";
process.env.DATAAPI_PARAM_HASH_KEY = process.env.DATAAPI_PARAM_HASH_KEY || "dataapi-integration-param-hash-key-32b";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const { createStudioServer } = require("../../src/server");
const { createPostgresStore } = require("../../src/server/store/postgres");
const { createDataSourceRegistry } = require("../../src/server/datasource");
const { CODES, KernelError } = require("../../src/kernel/errors");
const { ROLES } = require("../../src/kernel/roles");
const { getTestPostgresConnection, pgClientConfig, withTestSchema } = require("./helpers/postgres");

const connection = getTestPostgresConnection();
const allowedHosts = [connection.host];
const ADMIN_ACTOR = {
  id: "cluster-admin",
  roles: [ROLES.PLATFORM_ADMIN, ROLES.API_ADMIN, ROLES.DEVELOPER_OWNER, ROLES.REVIEWER],
  team: "platform"
};

function isKernelError(code) {
  return (error) => error instanceof KernelError && error.code === code;
}

function describeError(error) {
  return error && error.stack ? error.stack : String(error);
}

/**
 * Bounded wait with a referenced timer. Closes must not be able to hang the
 * test: the timer keeps the wait alive and is always cleared.
 */
function withDeadline(promise, timeoutMs, label, cause) {
  let timer = null;
  const deadline = new Promise((_resolve, reject) => {
    timer = setTimeout(() => {
      const error = new Error(`${label} did not complete within ${timeoutMs}ms`);
      error.timedOut = true;
      if (cause !== undefined) error.cause = cause;
      reject(error);
    }, timeoutMs);
  });
  return Promise.race([promise, deadline]).finally(() => clearTimeout(timer));
}

function definitionFor(schema) {
  return {
    api: {
      name: "Cluster Accounts",
      description: "Cluster visibility probe",
      path: "/cluster-accounts",
      method: "GET",
      operation: "SELECT",
      dataSource: "cluster-ds",
      limits: { maxRows: 10, timeoutMs: 2000 }
    },
    // The fixture table name must not collide with the store's own tables.
    sql: `SELECT customer_id, balance FROM "${schema}".cluster_accounts ORDER BY id`,
    params: [],
    fields: [
      { name: "customer_id", type: "TEXT", permission: "Allowed" },
      { name: "balance", type: "NUMERIC", permission: "Allowed" }
    ]
  };
}

// The two server instances close their own HTTP/retention/datasource resources
// with an internal budget of 5000ms (src/server/index.js) and the two stores
// close their own pool with an internal budget of 40000ms (postgres store).
// These outer bounds are those existing budgets plus a bounded margin; they do
// not enlarge the resources' own budgets and only prevent an unconfirmed close
// from hanging the test forever.
const SERVER_CLOSE_OUTER_BUDGET_MS = 15000;
const STORE_CLOSE_OUTER_BUDGET_MS = 45000;

/**
 * Closes one real server and observes the outcome. A failure is recorded, never
 * swallowed, and never prevents the remaining owned resources from closing.
 */
async function closeServerBounded(server, label, cleanupErrors) {
  if (!server) return;
  try {
    await withDeadline(server.close(), SERVER_CLOSE_OUTER_BUDGET_MS, `${label} close`);
  } catch (error) {
    cleanupErrors.push(new Error(`${label} close failed: ${describeError(error)}`, { cause: error }));
  }
}

/**
 * Closes one real store with at most one bounded retry.
 *
 * `store.close()` is retryable by design. The first failure is always recorded
 * and logged (never hidden behind a later success), and the retry only exists
 * to still confirm closure; if the retry also fails, both failures are kept.
 */
async function closeStoreBounded(store, label, cleanupErrors) {
  let firstFailure = null;
  try {
    await withDeadline(store.close(), STORE_CLOSE_OUTER_BUDGET_MS, `${label} close attempt 1`);
    return;
  } catch (error) {
    firstFailure = error;
  }
  const firstEntry = new Error(`${label} close failed on attempt 1: ${describeError(firstFailure)}`, {
    cause: firstFailure
  });
  firstEntry.closeAttempt = 1;
  firstEntry.retried = true;
  cleanupErrors.push(firstEntry);
  console.warn(`[pg-store-cluster] ${label} close failed on attempt 1; retrying once: ${describeError(firstFailure)}`);
  try {
    await withDeadline(store.close(), STORE_CLOSE_OUTER_BUDGET_MS, `${label} close attempt 2`);
  } catch (error) {
    cleanupErrors.push(
      new AggregateError([firstFailure, error], `${label} close was not confirmed after a retry`, {
        cause: firstFailure
      })
    );
  }
}

async function withTwoInstances(run) {
  return withTestSchema(connection, async ({ schema, executor }) => {
    const storeA = createPostgresStore({ schema, pool: pgClientConfig(connection), max: 3 });
    const storeB = createPostgresStore({ schema, pool: pgClientConfig(connection), max: 3 });
    let serverA = null;
    let serverB = null;
    let mainError;
    let result;
    const cleanupErrors = [];
    try {
      await Promise.all([storeA.ready, storeB.ready]);
      serverA = createStudioServer({ store: storeA, allowedHosts });
      serverB = createStudioServer({ store: storeB, allowedHosts });
      const urlA = (await serverA.listen(0, "127.0.0.1")).url;
      const urlB = (await serverB.listen(0, "127.0.0.1")).url;
      result = await run({ storeA, storeB, serverA, serverB, urlA, urlB, schema, executor });
    } catch (error) {
      mainError = error;
    } finally {
      // Servers first, then stores. Every owned resource is closed and
      // observed even when an earlier close failed, so a single failure can
      // never leave a later resource unclosed before the schema is dropped.
      await closeServerBounded(serverA, "server A", cleanupErrors);
      await closeServerBounded(serverB, "server B", cleanupErrors);
      await closeStoreBounded(storeA, "store A", cleanupErrors);
      await closeStoreBounded(storeB, "store B", cleanupErrors);
    }
    if (mainError !== undefined && mainError !== null) {
      // The primary assertion/body failure stays the thrown error; every
      // resource close failure is preserved on it instead of replacing it.
      if (cleanupErrors.length > 0) mainError.instanceCleanupErrors = cleanupErrors;
      throw mainError;
    }
    if (cleanupErrors.length > 0) {
      throw new AggregateError(cleanupErrors, "closing the two instances failed");
    }
    return result;
  });
}

test("instance A publishes and instance B reads and invokes it", async () => {
  await withTwoInstances(async ({ storeA, storeB, serverA, serverB, urlB, schema, executor }) => {
    await executor.query(
      `CREATE TABLE "${schema}".cluster_accounts (id serial PRIMARY KEY, customer_id text NOT NULL, balance numeric NOT NULL)`
    );
    await executor.query(
      `INSERT INTO "${schema}".cluster_accounts (customer_id, balance) VALUES ('c-1', 1000), ('c-2', 2000)`
    );

    const bootstrap = await serverA.identity.bootstrapAdmin({ id: "cluster-admin" });
    assert.ok(bootstrap.rawToken);

    const registryA = createDataSourceRegistry(storeA, { allowedHosts });
    await registryA.register({
      id: "cluster-ds",
      name: "Cluster live PostgreSQL",
      dialect: "postgresql",
      connection: { connectionString: connection.url }
    });

    const definition = definitionFor(schema);
    const proposed = await serverA.publication.propose({
      apiId: "cluster-api",
      definition,
      proposedBy: { id: "cluster-admin", roles: [ROLES.DEVELOPER_OWNER], team: "platform" }
    });
    await serverA.publication.activate({ candidateId: proposed.candidate.id, actor: ADMIN_ACTOR });

    // Instance B sees the release with identical content.
    const releaseOnB = await storeB.releases.getActive("cluster-api");
    assert.ok(releaseOnB, "instance B must see the release published by instance A");
    assert.deepEqual(releaseOnB.definition, definition);

    // Instance B serves the consumer route using the shared store and a real
    // data source connection.
    await storeB.consumers.create({ id: "cluster-consumer", name: "Cluster Consumer" });
    const credential = await serverB.identity.issueConsumerCredential("cluster-consumer");
    await storeB.bindings.create({
      consumerId: "cluster-consumer",
      apiId: "cluster-api",
      environment: "prod",
      allowedFields: ["customer_id", "balance"]
    });

    const response = await fetch(`${urlB}/svc/cluster-accounts`, {
      headers: { Authorization: `Bearer ${credential.rawSecret}` }
    });
    const body = await response.json();
    assert.equal(response.status, 200, `expected 200, got ${response.status}: ${JSON.stringify(body)}`);
    assert.equal(body.data.length, 2);
    assert.equal(body.data[0].customer_id, "c-1");
    assert.equal(body.meta.release, 1);

    // The invocation is recorded once in the shared store.
    const invocations = await storeA.invocations.list({ apiId: "cluster-api" });
    assert.equal(invocations.length, 1);
    assert.equal(invocations[0].outcome, "OK");
  });
});

test("concurrent activation of two candidates yields one release and one 409", async () => {
  await withTwoInstances(async ({ storeA, storeB, serverA, serverB }) => {
    await serverA.identity.bootstrapAdmin({ id: "cluster-admin" });
    const registry = createDataSourceRegistry(storeA, { allowedHosts });
    await registry.register({
      id: "cluster-ds",
      name: "Cluster live PostgreSQL",
      dialect: "postgresql",
      connection: { connectionString: connection.url }
    });

    const base = definitionFor("public");
    const definitionOne = { ...base, api: { ...base.api, description: "candidate one" } };
    const definitionTwo = {
      ...base,
      api: { ...base.api, description: "candidate two", path: "/cluster-accounts-two" }
    };

    const first = await serverA.publication.propose({
      apiId: "race-api",
      definition: definitionOne,
      proposedBy: { id: "author-1", roles: [ROLES.DEVELOPER_OWNER], team: "platform" }
    });
    const second = await serverA.publication.propose({
      apiId: "race-api",
      definition: definitionTwo,
      proposedBy: { id: "author-1", roles: [ROLES.DEVELOPER_OWNER], team: "platform" }
    });
    assert.equal(first.candidate.state, "Ready");
    assert.equal(second.candidate.state, "Ready");

    const results = await Promise.allSettled([
      serverA.publication.activate({ candidateId: first.candidate.id, actor: { ...ADMIN_ACTOR, id: "admin-a" } }),
      serverB.publication.activate({ candidateId: second.candidate.id, actor: { ...ADMIN_ACTOR, id: "admin-b" } })
    ]);

    const fulfilled = results.filter((result) => result.status === "fulfilled");
    const rejected = results.filter((result) => result.status === "rejected");
    assert.equal(fulfilled.length, 1, "exactly one activation must succeed");
    assert.equal(rejected.length, 1, "the other activation must be refused");
    assert.ok(
      isKernelError(CODES.SQLAPI_RELEASE_BASE_STALE)(rejected[0].reason),
      `expected a stale/conflict business error, got ${rejected[0].reason && rejected[0].reason.code}`
    );

    const releases = await storeA.releases.list("race-api");
    assert.equal(releases.length, 1, "no duplicate release may be created");
    assert.equal(releases[0].releaseNo, 1);
    assert.equal((await storeA.apis.get("race-api")).activeReleaseNo, 1);
    assert.equal((await storeB.apis.get("race-api")).activeReleaseNo, 1, "both instances agree on the active release");
  });
});

test("a management transaction with a failing audit write leaves no change across instances", async () => {
  await withTwoInstances(async ({ storeA, storeB, serverA, urlB }) => {
    const bootstrap = await serverA.identity.bootstrapAdmin({ id: "cluster-admin" });

    const original = storeB.auditEvents.create.bind(storeB.auditEvents);
    storeB.auditEvents.create = async () => {
      throw new Error("audit write failure injection");
    };
    try {
      const response = await fetch(`${urlB}/manage/consumers`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${bootstrap.rawToken}`,
          "Content-Type": "application/json"
        },
        body: JSON.stringify({ id: "audit-rollback-consumer", name: "Audit Rollback" })
      });
      assert.ok(response.status >= 500, `expected 5xx, got ${response.status}`);
    } finally {
      storeB.auditEvents.create = original;
    }

    assert.equal(
      await storeA.consumers.get("audit-rollback-consumer"),
      null,
      "the other instance must not observe a change from the failed transaction"
    );
    assert.equal(await storeB.consumers.get("audit-rollback-consumer"), null);
  });
});

test("a primary failure is preserved while every owned resource still closes", async () => {
  const sentinel = new Error("primary assertion sentinel");
  let storeACloseAttempts = 0;
  let storeBCloseCompleted = false;
  let serverACloseCompleted = false;
  let serverBCloseCompleted = false;

  await assert.rejects(
    () =>
      withTwoInstances(async ({ storeA, storeB, serverA, serverB }) => {
        // Observe each real close completing; the wrappers only record, they do
        // not replace the real close or simulate a close event.
        const realServerAClose = serverA.close.bind(serverA);
        serverA.close = async (...args) => {
          const closed = await realServerAClose(...args);
          serverACloseCompleted = true;
          return closed;
        };
        const realServerBClose = serverB.close.bind(serverB);
        serverB.close = async (...args) => {
          const closed = await realServerBClose(...args);
          serverBCloseCompleted = true;
          return closed;
        };
        const realStoreBClose = storeB.close.bind(storeB);
        storeB.close = async (...args) => {
          const closed = await realStoreBClose(...args);
          storeBCloseCompleted = true;
          return closed;
        };
        // A controlled rejection exactly once, only after the real close has
        // already completed. The real close is never mocked.
        const realStoreAClose = storeA.close.bind(storeA);
        storeA.close = async (...args) => {
          const closed = await realStoreAClose(...args);
          storeACloseAttempts += 1;
          if (storeACloseAttempts === 1) {
            throw new KernelError(
              CODES.SQLAPI_DATASOURCE_UNAVAILABLE,
              "controlled close rejection after a real close",
              { retry: true }
            );
          }
          return closed;
        };
        throw sentinel;
      }),
    (error) => {
      assert.equal(error, sentinel, "the primary body failure must be preserved");
      const recorded = error.instanceCleanupErrors || [];
      assert.ok(
        recorded.some((entry) => String(entry.message).includes("controlled close rejection after a real close")),
        "the controlled close failure must be preserved on the primary error"
      );
      return true;
    }
  );

  assert.equal(serverACloseCompleted, true, "server A must still complete its own close");
  assert.equal(serverBCloseCompleted, true, "server B must still complete its own close");
  assert.equal(storeBCloseCompleted, true, "store B must still close even when store A's cleanup failed");
  assert.equal(storeACloseAttempts, 2, "store A must really close and then be retried exactly once");
});
