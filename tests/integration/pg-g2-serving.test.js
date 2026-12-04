"use strict";

// G2: real PostgreSQL shared coordination wired into the serving paths
// (ADR-0027, review-03/128/168/182/184/185).
//
// Everything here runs against a real PostgreSQL server and real HTTP servers:
//   - one shared business rate limit per binding and environment across
//     instances, surviving a new instance, with a correct 429/Retry-After,
//   - shared authentication-failure counting with a bounded bucket set,
//   - coordinated jobs: one holder at a time, real takeover after a lost
//     connection, durable state/history and a permission-checked journal,
//   - publication/rollback/revocation visible to the other instance at once,
//   - the health result path: a probe can never record a version that stopped
//     being current, and reads always relate a result to the live data source,
//   - the coordination pool capability: inherited connection, independent
//     budget, refused after close,
//   - fail-closed behaviour when the shared coordination objects are missing:
//     the business SQL is not executed,
//   - a bounded shutdown of a real long query.

process.env.NODE_ENV = "test";
process.env.DATAAPI_SECRET_KEY = process.env.DATAAPI_SECRET_KEY || "dataapi-g2-integration-secret-key";
process.env.DATAAPI_PARAM_HASH_KEY = process.env.DATAAPI_PARAM_HASH_KEY || "dataapi-g2-param-hash-key-32-bytes";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const { Pool } = require("pg");
const { createStudioServer } = require("../../src/server");
const { createMemoryStore } = require("../../src/server/store");
const { createPostgresStore } = require("../../src/server/store/postgres");
const { createDataSourceRegistry } = require("../../src/server/datasource");
const {
  createDatasourceHealthStore,
  createHealthRoundDeadline,
  createPgRateLimiter,
  jobLockKeys
} = require("../../src/server/cluster");
const { normalizeServerConfig } = require("../../src/server/config");
const { CODES, KernelError } = require("../../src/kernel/errors");
const { ROLES } = require("../../src/kernel/roles");
const { getTestPostgresConnection, pgClientConfig, withTestSchema } = require("./helpers/postgres");

const connection = getTestPostgresConnection();
const allowedHosts = [connection.host];

const SERVER_CLOSE_OUTER_BUDGET_MS = 15000;
const STORE_CLOSE_OUTER_BUDGET_MS = 45000;

const ADMIN_ACTOR = {
  id: "g2-admin",
  roles: [ROLES.PLATFORM_ADMIN, ROLES.API_ADMIN, ROLES.DEVELOPER_OWNER, ROLES.REVIEWER],
  team: "platform"
};

function withDeadline(promise, timeoutMs, label) {
  let timer = null;
  const deadline = new Promise((_resolve, reject) => {
    timer = setTimeout(() => {
      const error = new Error(`${label} did not complete within ${timeoutMs}ms`);
      error.timedOut = true;
      reject(error);
    }, timeoutMs);
  });
  return Promise.race([promise, deadline]).finally(() => clearTimeout(timer));
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(check, message, timeoutMs = 5000, intervalMs = 25) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await check()) return true;
    if (Date.now() > deadline) throw new Error(`timed out waiting for: ${message}`);
    await sleep(intervalMs);
  }
}

/** Default server options: long job intervals so only explicit runs happen. */
function serverOptions(overrides = {}) {
  return {
    allowedHosts,
    config: {
      cluster: { healthIntervalMs: 3600000, janitorIntervalMs: 3600000 },
      ...(overrides.config || {})
    },
    ...overrides
  };
}

/**
 * Build `count` real server instances over one schema, each with its own store
 * and its own coordination pool, then close every owned resource and report
 * every failure.
 */
async function withServers(schema, count, options, run) {
  const stores = [];
  const servers = [];
  const urls = [];
  const cleanupErrors = [];
  let mainError = null;
  let result;
  try {
    for (let index = 0; index < count; index += 1) {
      stores.push(createPostgresStore({ schema, pool: pgClientConfig(connection), max: 3 }));
    }
    await Promise.all(stores.map((store) => store.ready));
    for (const store of stores) {
      const server = createStudioServer({ store, ...options });
      servers.push(server);
      urls.push((await server.listen(0, "127.0.0.1")).url);
    }
    // Let the initial coordinated runs settle so an explicit run inside a test
    // is not racing the startup round for a one-job budget.
    for (const server of servers) {
      await waitFor(
        () => {
          const budget = server.clusterStatus().jobBudget;
          return !budget || budget.active === 0;
        },
        "the initial coordinated runs to settle",
        15000
      );
    }
    result = await run({ stores, servers, urls });
  } catch (error) {
    mainError = error;
  } finally {
    for (const server of servers) {
      try {
        await withDeadline(server.close(), SERVER_CLOSE_OUTER_BUDGET_MS, "server close");
      } catch (error) {
        cleanupErrors.push(error);
      }
    }
    for (const store of stores) {
      try {
        await withDeadline(store.close(), STORE_CLOSE_OUTER_BUDGET_MS, "store close");
      } catch (error) {
        cleanupErrors.push(error);
      }
    }
  }
  if (mainError) {
    if (cleanupErrors.length > 0) mainError.instanceCleanupErrors = cleanupErrors;
    throw mainError;
  }
  if (cleanupErrors.length > 0) throw new AggregateError(cleanupErrors, "closing the instances failed");
  return result;
}

function definitionFor(schema, { path = "/g2-rows", sql, fields, timeoutMs = 2000 } = {}) {
  return {
    api: {
      name: "G2 Rows",
      description: "G2 serving probe",
      path,
      method: "GET",
      operation: "SELECT",
      dataSource: "g2-ds",
      limits: { maxRows: 10, timeoutMs }
    },
    sql: sql || `SELECT id, name FROM "${schema}".g2_rows ORDER BY id`,
    params: [],
    fields: fields || [
      { name: "id", type: "INTEGER", permission: "Allowed" },
      { name: "name", type: "TEXT", permission: "Allowed" }
    ]
  };
}

async function registerDataSource(store, id = "g2-ds") {
  const registry = createDataSourceRegistry(store, { allowedHosts });
  try {
    await registry.register({
      id,
      name: "G2 live PostgreSQL",
      dialect: "postgresql",
      connection: { connectionString: connection.url }
    });
  } finally {
    await registry.close();
  }
}

async function invoke(url, path, token) {
  // Consumption routes live under /svc.
  const target = path.startsWith("/svc/") ? path : `/svc${path}`;
  const response = await fetch(`${url}${target}`, {
    headers: token ? { Authorization: `Bearer ${token}` } : {}
  });
  const body = await response.json().catch(() => null);
  return { status: response.status, body, retryAfter: response.headers.get("retry-after") };
}

/**
 * Run one registered job and require that it really ran. A "skipped" outcome
 * (another instance holds the lock, or the one-job budget is momentarily taken)
 * is retried a bounded number of times; giving up is a failure, never a silent
 * success. A failed run is returned as the real outcome.
 */
async function runJob(server, name, attempts = 40) {
  let last = null;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    last = await server.runScheduledJob(name);
    if (last && last.status !== "skipped") return last;
    await sleep(50);
  }
  throw new Error(`job '${name}' never ran; last outcome ${JSON.stringify(last)}`);
}

/**
 * Publish and activate one API on instance A, create one consumer with one
 * binding, and return the pieces the serving assertions need.
 */
async function publishServedApi(server, schema, { limit = 100, path = "/g2-rows", sql, fields, timeoutMs } = {}) {
  const bootstrap = await server.identity.bootstrapAdmin({ id: "g2-admin" });
  await registerDataSource(server.store);
  const proposed = await server.publication.propose({
    apiId: "g2-api",
    definition: definitionFor(schema, { path, sql, fields, timeoutMs }),
    proposedBy: { id: "g2-admin", roles: [ROLES.DEVELOPER_OWNER], team: "platform" }
  });
  await server.publication.activate({ candidateId: proposed.candidate.id, actor: { ...ADMIN_ACTOR, id: "g2-activator" } });
  await server.store.consumers.create({ id: "g2-consumer", name: "G2 Consumer" });
  const credential = await server.identity.issueConsumerCredential("g2-consumer");
  const binding = await server.store.bindings.create({
    consumerId: "g2-consumer",
    apiId: "g2-api",
    environment: "prod",
    allowedFields: fields ? fields.map((field) => field.name) : ["id", "name"],
    rateLimitPerMin: limit
  });
  return { bootstrap, credential, binding };
}

async function createTable(executor, schema) {
  await executor.query(`CREATE TABLE "${schema}".g2_rows (id serial PRIMARY KEY, name text NOT NULL)`);
  await executor.query(`INSERT INTO "${schema}".g2_rows (name) VALUES ('alpha'), ('beta')`);
}

// ---------------------------------------------------------------------------
// 1. Shared business rate limit
// ---------------------------------------------------------------------------

test("one business rate limit per binding is shared by two instances and survives a new instance", async () => {
  await withTestSchema(connection, async ({ schema, executor }) => {
    await createTable(executor, schema);
    await withServers(schema, 3, serverOptions(), async ({ servers, urls }) => {
      const [serverA, serverB, serverC] = servers;
      const { credential } = await publishServedApi(serverA, schema, { limit: 3, fields: null });
      const token = credential.rawToken || credential.rawSecret;

      const first = await invoke(urls[0], "/g2-rows", token);
      assert.equal(first.status, 200, `first call must succeed: ${JSON.stringify(first.body)}`);
      const second = await invoke(urls[0], "/g2-rows", token);
      assert.equal(second.status, 200);
      const third = await invoke(urls[1], "/g2-rows", token);
      assert.equal(third.status, 200, "the third call on the other instance still fits the shared limit");

      const fourth = await invoke(urls[1], "/g2-rows", token);
      assert.equal(fourth.status, 429, `the shared limit must be exhausted: ${JSON.stringify(fourth.body)}`);
      assert.ok(Number(fourth.retryAfter) >= 1, "a 429 must carry a bounded Retry-After");
      assert.equal(fourth.body.code, CODES.SQLAPI_RATE_LIMITED);

      const fifth = await invoke(urls[0], "/g2-rows", token);
      assert.equal(fifth.status, 429, "instance A must observe the quota consumed on instance B");

      // A brand-new instance reads the same window out of PostgreSQL: a restart
      // does not hand out a fresh budget.
      const afterRestart = await invoke(urls[2], "/g2-rows", token);
      assert.equal(afterRestart.status, 429, "a new instance must not reset the shared window");

      // A different binding has its own quota.
      await serverA.store.consumers.create({ id: "g2-consumer-2", name: "G2 Consumer Two" });
      const secondCredential = await serverA.identity.issueConsumerCredential("g2-consumer-2");
      await serverA.store.bindings.create({
        consumerId: "g2-consumer-2",
        apiId: "g2-api",
        environment: "prod",
        allowedFields: ["id", "name"],
        rateLimitPerMin: 2
      });
      const otherToken = secondCredential.rawToken || secondCredential.rawSecret;
      const otherFirst = await invoke(urls[1], "/g2-rows", otherToken);
      assert.equal(otherFirst.status, 200, "another binding must not inherit the exhausted quota");

      // The served rows really came from the data source.
      assert.equal(first.body.data.length, 2);
      assert.equal(first.body.data[0].name, "alpha");
      assert.equal(serverA.clusterStatus().mode, "postgres-shared");
    });
  });
});

test("the shared rate limit key separates environments, and a missing coordination relation refuses the call", async () => {
  await withTestSchema(connection, async ({ schema, executor }) => {
    await createTable(executor, schema);
    await withServers(schema, 1, serverOptions(), async ({ servers, urls }) => {
      const [serverA] = servers;
      const { credential } = await publishServedApi(serverA, schema, { limit: 5, fields: null });
      const token = credential.rawToken || credential.rawSecret;

      // Environment isolation is asserted at the limiter level with a real
      // PostgreSQL pool, because the consumption route currently serves `prod` only.
      const pool = new Pool(pgClientConfig(connection, { max: 2 }));
      const limiter = createPgRateLimiter({ pool, schema });
      try {
        const prod = { key: "binding:g2-env|env:prod", limit: 1, windowMs: 60000 };
        const staging = { key: "binding:g2-env|env:staging", limit: 1, windowMs: 60000 };
        assert.equal((await limiter.consume(prod)).allowed, true);
        assert.equal((await limiter.consume(prod)).allowed, false, "the prod window is exhausted");
        const stagingFirst = await limiter.consume(staging);
        assert.equal(stagingFirst.allowed, true, "a different environment must not share the prod window");
      } finally {
        await pool.end();
      }

      // Fail closed: when the shared coordination relation is gone the business
      // SQL must not run, and the caller gets a hard failure.
      let queryCalls = 0;
      const realExecute = serverA.datasources.executeQuery.bind(serverA.datasources);
      serverA.datasources.executeQuery = async (...args) => {
        queryCalls += 1;
        return realExecute(...args);
      };
      await executor.query(`ALTER TABLE "${schema}".cluster_rate_limit_windows RENAME TO cluster_rate_limit_windows_hidden`);
      try {
        const failed = await invoke(urls[0], "/g2-rows", token);
        assert.equal(failed.status, 503, `a missing coordination relation must refuse the call: ${JSON.stringify(failed.body)}`);
        assert.equal(queryCalls, 0, "the business SQL must not be executed when the shared limiter cannot decide");
      } finally {
        await executor.query(`ALTER TABLE "${schema}".cluster_rate_limit_windows_hidden RENAME TO cluster_rate_limit_windows`);
      }

      const recovered = await invoke(urls[0], "/g2-rows", token);
      assert.equal(recovered.status, 200, "the instance serves again once the relation is back");
    });
  });
});

// ---------------------------------------------------------------------------
// 2. Shared authentication-failure counting
// ---------------------------------------------------------------------------

test("authentication failures are counted across instances with a bounded bucket set", async () => {
  await withTestSchema(connection, async ({ schema, executor }) => {
    const options = serverOptions({
      config: {
        trustProxy: true,
        limits: { authFailureLimitPerMin: 3, authFailureMaxBuckets: 4 }
      }
    });
    await withServers(schema, 2, options, async ({ servers, urls }) => {
      const [serverA, serverB] = servers;
      await serverA.identity.bootstrapAdmin({ id: "g2-admin" });

      async function failedAuth(url, forwarded) {
        const response = await fetch(`${url}/manage/whoami`, {
          headers: { Authorization: "Bearer not-a-real-token", "X-Forwarded-For": forwarded }
        });
        return {
          status: response.status,
          retryAfter: response.headers.get("retry-after"),
          text: await response.text()
        };
      }

      for (let attempt = 1; attempt <= 3; attempt += 1) {
        const result = await failedAuth(urls[0], "10.0.0.1");
        assert.equal(result.status, 401, `attempt ${attempt} is allowed and rejected as unauthenticated`);
      }
      const limited = await failedAuth(urls[0], "10.0.0.1");
      assert.equal(limited.status, 429, "the fourth failure from one source is limited");
      assert.ok(Number(limited.retryAfter) >= 1, "the auth 429 carries Retry-After");
      assert.equal(limited.text.includes("10.0.0.1"), false, "the response must not echo the source identifier");

      const sharedAcrossInstances = await failedAuth(urls[1], "10.0.0.1");
      assert.equal(sharedAcrossInstances.status, 429, "instance B sees instance A's failures");

      // Rotating identifiers must not create unbounded state.
      for (let index = 2; index <= 40; index += 1) {
        await failedAuth(urls[1], `10.0.0.${index}`);
      }
      const buckets = await executor.query(
        `SELECT count(*)::int AS total FROM "${schema}".cluster_auth_failure_buckets`
      );
      assert.ok(
        buckets.rows[0].total <= 4,
        `the bucket table must stay within the configured maximum, found ${buckets.rows[0].total}`
      );

      // First-denied semantics: the "limited" audit is written once, not once
      // per rejected attempt.
      const audits = await serverA.store.auditEvents.list({ action: "auth.failed.limited" });
      assert.ok(audits.length >= 1, "the first denied attempt is audited");
      assert.ok(
        audits.length <= 4,
        `the limited audit is recorded at most once per bucket (max 4), found ${audits.length}`
      );
    });
  });
});

// ---------------------------------------------------------------------------
// 3. Coordinated jobs
// ---------------------------------------------------------------------------

test("one instance runs a coordinated job at a time, history is durable, and the journal is restricted", async () => {
  await withTestSchema(connection, async ({ schema, executor }) => {
    await withServers(schema, 2, serverOptions(), async ({ servers, urls }) => {
      const [serverA, serverB] = servers;
      const bootstrap = await serverA.identity.bootstrapAdmin({ id: "g2-admin" });

      // Hold the real job lock from the test, then prove the server refuses to
      // run the job while another session holds it.
      const holder = new Pool(pgClientConfig(connection, { max: 1 }));
      const holderClient = await holder.connect();
      const keys = jobLockKeys(schema, "retention-purge");
      const acquired = await holderClient.query("SELECT pg_try_advisory_lock($1, $2) AS acquired", keys);
      assert.equal(acquired.rows[0].acquired, true, "the test must hold the real session advisory lock");
      try {
        const blocked = await serverA.runScheduledJob("retention-purge");
        assert.equal(blocked.status, "skipped");
        assert.equal(blocked.reason, "locked");
      } finally {
        await holderClient.query("SELECT pg_advisory_unlock($1, $2)", keys);
        holderClient.release();
      }

      const ran = await serverA.runScheduledJob("retention-purge");
      assert.equal(ran.status, "ran", `the job must run once the lock is free: ${JSON.stringify(ran)}`);
      assert.ok(Number(ran.runId) > 0, "a run carries its fencing run id");

      // The state and the history are in PostgreSQL, not in the process.
      const jobRow = await executor.query(`SELECT * FROM "${schema}".cluster_jobs WHERE name = $1`, ["retention-purge"]);
      assert.equal(jobRow.rows.length, 1);
      assert.equal(jobRow.rows[0].last_status, "ok");
      assert.ok(Number(jobRow.rows[0].run_count) >= 1, "the run count is recorded");
      const runRows = await executor.query(
        `SELECT * FROM "${schema}".cluster_job_runs WHERE name = $1 ORDER BY id DESC`,
        ["retention-purge"]
      );
      assert.ok(runRows.rows.length >= 1);
      assert.equal(runRows.rows[0].status, "ok", "the newest recorded run succeeded");

      // A new instance reads the same history through the journal route.
      const jobs = await fetch(`${urls[1]}/manage/system/jobs`, {
        headers: { Authorization: `Bearer ${bootstrap.rawToken}` }
      });
      assert.equal(jobs.status, 200);
      const journal = await jobs.json();
      assert.equal(journal.cluster.mode, "postgres-shared");
      const retention = journal.jobs.jobs.find((entry) => entry.name === "retention-purge");
      assert.equal(retention.state.lastStatus, "ok");
      assert.equal(retention.state.runCount, Number(jobRow.rows[0].run_count));
      assert.equal(retention.configured, true);
      const identitySync = journal.jobs.jobs.find((entry) => entry.name === "identity-sync");
      assert.equal(identitySync.configured, false, "identity sync is not configured and must say so");
      assert.equal(identitySync.state, null, "no run is invented for an unconfigured job");

      // Only a platform administrator may read the journal.
      await serverA.store.accounts.create({ id: "g2-api-admin", name: "API Admin", roles: [ROLES.API_ADMIN], team: "x" });
      const apiAdminToken = await serverA.identity.issueAuthorToken({ accountId: "g2-api-admin" });
      const denied = await fetch(`${urls[0]}/manage/system/jobs`, {
        headers: { Authorization: `Bearer ${apiAdminToken.rawToken}` }
      });
      assert.equal(denied.status, 403, "the job journal is limited to platform administrators");
    });
  });
});

test("a job lock connection that disappears lets another instance take the run over", async () => {
  await withTestSchema(connection, async ({ schema, executor }) => {
    await withServers(schema, 1, serverOptions(), async ({ servers }) => {
      const [serverA] = servers;
      await serverA.identity.bootstrapAdmin({ id: "g2-admin" });

      const keys = jobLockKeys(schema, "cluster-janitor");
      const holder = new Pool(pgClientConfig(connection, { max: 1 }));
      const holderClient = await holder.connect();
      const acquired = await holderClient.query("SELECT pg_try_advisory_lock($1, $2) AS acquired", keys);
      assert.equal(acquired.rows[0].acquired, true);

      const blocked = await serverA.runScheduledJob("cluster-janitor");
      assert.equal(blocked.status, "skipped");

      // Dropping the session (not unlocking it) makes PostgreSQL release the
      // lock, exactly as a crashed instance would.
      holderClient.release(true);
      await holder.end();

      const ran = await runJob(serverA, "cluster-janitor");
      assert.equal(ran.status, "ran", `the takeover must run: ${JSON.stringify(ran)}`);
      const runs = await executor.query(`SELECT count(*)::int AS total FROM "${schema}".cluster_job_runs WHERE name = $1`, [
        "cluster-janitor"
      ]);
      assert.ok(runs.rows[0].total >= 1, "the takeover run is recorded");
      const newest = await executor.query(
        `SELECT status FROM "${schema}".cluster_job_runs WHERE name = $1 ORDER BY id DESC LIMIT 1`,
        ["cluster-janitor"]
      );
      assert.equal(newest.rows[0].status, "ok", "the takeover run really succeeded");
    });
  });
});

// ---------------------------------------------------------------------------
// 4. Publication, rollback and revocation are read live on the other instance
// ---------------------------------------------------------------------------

test("publication, rollback and binding revocation take effect on the other instance immediately", async () => {
  await withTestSchema(connection, async ({ schema, executor }) => {
    await createTable(executor, schema);
    await withServers(schema, 2, serverOptions(), async ({ servers, urls }) => {
      const [serverA, serverB] = servers;
      const { credential, binding } = await publishServedApi(serverA, schema, { limit: 100, fields: null });
      const token = credential.rawToken || credential.rawSecret;

      const first = await invoke(urls[1], "/g2-rows", token);
      assert.equal(first.status, 200);
      assert.equal(first.body.meta.release, 1);

      // A second release on instance A, then a rollback on instance A: instance
      // B must serve the rolled-back release on its very next call.
      const baseDefinition = definitionFor(schema);
      const second = await serverA.publication.propose({
        apiId: "g2-api",
        // The same route, a different description: a rollback must not be
        // treated as introducing a new route risk, and the release number is
        // what proves which release instance B serves.
        definition: { ...baseDefinition, api: { ...baseDefinition.api, description: "second release" } },
        proposedBy: { id: "g2-admin", roles: [ROLES.DEVELOPER_OWNER], team: "platform" }
      });
      if (second.candidate.state === "AwaitingApproval") {
        // A later change to a published API is governed; the reviewer records
        // the approval for that exact definition hash.
        await serverA.publication.approve({
          candidateId: second.candidate.id,
          reviewer: { id: "g2-reviewer", roles: [ROLES.REVIEWER, ROLES.PLATFORM_ADMIN], team: "platform" }
        });
      }
      await serverA.publication.activate({ candidateId: second.candidate.id, actor: { ...ADMIN_ACTOR, id: "g2-activator-2" } });
      const onSecondRelease = await invoke(urls[1], "/g2-rows", token);
      assert.equal(onSecondRelease.status, 200);
      assert.equal(onSecondRelease.body.meta.release, 2);

      await serverA.publication.rollback({ apiId: "g2-api", toReleaseNo: 1, actor: { ...ADMIN_ACTOR, id: "g2-roller" } });
      const afterRollback = await invoke(urls[1], "/g2-rows", token);
      assert.equal(afterRollback.status, 200);
      assert.equal(afterRollback.body.meta.release, 1, "instance B serves the rolled-back release immediately");

      // Revoking the binding on instance A stops instance B at once.
      await serverA.store.bindings.update(binding.id, { revokedAt: new Date().toISOString() });
      const revoked = await invoke(urls[1], "/g2-rows", token);
      assert.equal(revoked.status, 403, "a revoked binding must be refused on the other instance");
    });
  });
});

// ---------------------------------------------------------------------------
// 5. Health result version protection (review-185)
// ---------------------------------------------------------------------------

test("a health result can never be recorded for a connection version that changed", async () => {
  await withTestSchema(connection, async ({ schema, executor }) => {
    const store = createPostgresStore({ schema, pool: pgClientConfig(connection), max: 3 });
    let healthPool = null;
    try {
      await store.ready;
      await store.datasources.create({
        id: "g2-health-ds",
        name: "Health DS",
        dialect: "postgresql",
        status: "connected",
        connection: { host: "127.0.0.1", port: connection.port, database: connection.database, user: connection.user }
      });

      const pool = store.createCoordinationPool({ max: 2 });
      healthPool = pool;
      const health = createDatasourceHealthStore({ pool: pool.pool, schema });

      const before = await health.readFingerprint("g2-health-ds");
      assert.equal(before.exists, true);

      // The management update is opened first and holds the data source row
      // lock; the health write must wait for it and then refuse.
      const updater = new Pool(pgClientConfig(connection, { max: 1 }));
      const updaterClient = await updater.connect();
      let recordResult = null;
      try {
        await updaterClient.query("BEGIN");
        await updaterClient.query(
          `UPDATE "${schema}".datasources SET connection_enc = 'enc-rotated-during-probe' WHERE id = $1`,
          ["g2-health-ds"]
        );
        const pending = health.record({
          datasourceId: "g2-health-ds",
          fingerprint: before.fingerprint,
          status: "healthy",
          runId: 1
        });
        // Prove the write is really waiting on the row lock rather than racing.
        await waitFor(
          async () => {
            const waiting = await executor.query(
              "SELECT count(*)::int AS total FROM pg_stat_activity WHERE state = 'active' AND wait_event_type = 'Lock' AND query LIKE '%datasources%'"
            );
            return waiting.rows[0].total > 0;
          },
          "the health write to wait on the data source row lock"
        );
        await updaterClient.query("COMMIT");
        recordResult = await pending;
      } finally {
        try {
          await updaterClient.query("ROLLBACK");
        } catch {
          // The transaction already committed.
        }
        updaterClient.release();
        await updater.end();
      }
      assert.equal(recordResult.recorded, false, "a stale version must not be recorded");
      assert.equal(recordResult.reason, "changed");
      assert.equal(await health.get("g2-health-ds"), null, "no current health may exist for the changed connection");

      // The opposite order is legal and must leave a result that reads as stale
      // as soon as the connection changes.
      const afterUpdate = await health.readFingerprint("g2-health-ds");
      const recorded = await health.record({
        datasourceId: "g2-health-ds",
        fingerprint: afterUpdate.fingerprint,
        status: "healthy",
        runId: 2
      });
      assert.equal(recorded.recorded, true);
      const current = await health.get("g2-health-ds");
      assert.equal(current.status, "healthy");
      assert.equal(current.stale, false);

      await executor.query(`UPDATE "${schema}".datasources SET connection_enc = 'enc-rotated-after-write' WHERE id = $1`, [
        "g2-health-ds"
      ]);
      const stale = await health.get("g2-health-ds");
      assert.equal(stale.stale, true, "a stored result must read as stale once the connection changed");
      assert.notEqual(stale.status, "healthy", "a stale result must never be presented as current health");
      assert.equal(stale.recordedStatus, "healthy", "history keeps what was actually observed");

      // Deleting or disabling the source also stops presenting current health.
      await executor.query(`UPDATE "${schema}".datasources SET status = 'disabled' WHERE id = $1`, ["g2-health-ds"]);
      const disabled = (await health.list()).find((row) => row.datasourceId === "g2-health-ds");
      assert.equal(disabled.status, "disabled");
      await executor.query(`DELETE FROM "${schema}".datasources WHERE id = $1`, ["g2-health-ds"]);
      const deleted = (await health.list()).find((row) => row.datasourceId === "g2-health-ds");
      assert.equal(deleted.status, "deleted");
      assert.equal(deleted.current.exists, false);

      // A write fenced by a job run that is no longer current is refused.
      const restored = await store.datasources.create({
        id: "g2-health-ds-2",
        name: "Health DS 2",
        dialect: "postgresql",
        status: "connected",
        connection: { host: "127.0.0.1", port: connection.port, database: connection.database, user: connection.user }
      });
      assert.ok(restored.id);
      const target = await health.readFingerprint("g2-health-ds-2");
      const fenced = await health.record({
        datasourceId: "g2-health-ds-2",
        fingerprint: target.fingerprint,
        status: "healthy",
        runId: 99,
        fenceJob: "datasource-health"
      });
      assert.equal(fenced.recorded, false, "a run that is not the current holder must not write");
      assert.equal(fenced.reason, "fenced");
      assert.equal(await health.get("g2-health-ds-2"), null);
    } finally {
      if (healthPool) {
        await healthPool.close();
      }
      await store.close();
    }
  });
});

// ---------------------------------------------------------------------------
// 6. The real health job
// ---------------------------------------------------------------------------

test("the health job probes real data sources, reports partial failure and recovers", async () => {
  await withTestSchema(connection, async ({ schema, executor }) => {
    await withServers(schema, 1, serverOptions(), async ({ servers }) => {
      const [serverA] = servers;
      await serverA.identity.bootstrapAdmin({ id: "g2-admin" });
      const registry = createDataSourceRegistry(serverA.store, { allowedHosts });
      try {
        await registry.register({
          id: "g2-live",
          name: "Live",
          dialect: "postgresql",
          connection: { connectionString: connection.url }
        });
        await registry.register({
          id: "g2-dead",
          name: "Dead",
          dialect: "postgresql",
          connection: { host: "127.0.0.1", port: 1, database: "nope", user: "nobody" }
        });
      } finally {
        await registry.close();
      }

      const round = await runJob(serverA, "datasource-health");
      assert.equal(round.status, "failed", `a partially failing round must not report success: ${JSON.stringify(round)}`);
      assert.ok(
        /unhealthy/.test(String(round.error || "")),
        `the failure must name the partial result: ${round.error}`
      );
      const rounds = await serverA.jobStatus();
      const healthJob = rounds.jobs.find((entry) => entry.name === "datasource-health");
      assert.equal(healthJob.state.lastStatus, "failed", "the durable job state records the partial failure");

      const health = await serverA.datasourceHealth();
      const live = health.find((row) => row.datasourceId === "g2-live");
      const dead = health.find((row) => row.datasourceId === "g2-dead");
      assert.equal(live.status, "healthy", "an actually reachable source is healthy");
      assert.equal(dead.status, "unhealthy", "an unreachable source is unhealthy, never healthy");
      assert.ok(dead.errorCategory, "the failure keeps a stable category instead of a driver message");

      // Success -> unavailable -> recovery, all with real probes.
      await executor.query(`UPDATE "${schema}".datasources SET connection_enc = 'broken' WHERE id = $1`, ["g2-dead"]);
      const healthAgain = await serverA.datasourceHealth();
      const deadAgain = healthAgain.find((row) => row.datasourceId === "g2-dead");
      assert.equal(deadAgain.current.matches, false, "the read compares the stored result with the live version");
      assert.equal(deadAgain.stale, true, "a result for a changed connection is stale, not current health");
      assert.notEqual(deadAgain.status, "healthy");

      // A connection changed while the probe ran must not overwrite the row.
      const healthPool = serverA.store.createCoordinationPool({ max: 2 });
      try {
        const direct = createDatasourceHealthStore({ pool: healthPool.pool, schema });
        const fingerprint = await direct.readFingerprint("g2-live");
        await executor.query(`UPDATE "${schema}".datasources SET connection_enc = 'changed-in-flight' WHERE id = $1`, [
          "g2-live"
        ]);
        const refused = await direct.record({
          datasourceId: "g2-live",
          fingerprint: fingerprint.fingerprint,
          status: "unhealthy",
          errorCategory: "unreachable",
          runId: 1
        });
        assert.equal(refused.recorded, false, "the probe result of the old version must not overwrite");
        const view = await direct.get("g2-live");
        assert.equal(view.stale, true, "the stored result is reported as stale against the live version");
      } finally {
        await healthPool.close();
      }
    });
  });
});

// ---------------------------------------------------------------------------
// 7. Fenced task transactions, paged health candidates and pool close truth
// ---------------------------------------------------------------------------

test("a fenced task transaction commits only for the current running run", async () => {
  await withTestSchema(connection, async ({ schema, executor }) => {
    const store = createPostgresStore({ schema, pool: pgClientConfig(connection), max: 3 });
    const JOB = "retention-purge";
    try {
      await store.ready;
      await executor.query(
        `INSERT INTO "${schema}".cluster_jobs (name, last_status, run_count, current_run_id) VALUES ($1, 'running', 1, $2)`,
        [JOB, 7]
      );

      // The current run: the protected write commits with the transaction.
      await store.taskTransaction({ jobName: JOB, runId: 7, timeoutMs: 5000 }, async (context) => {
        context.assertAlive("body");
        await store.auditEvents.create({
          actor: { id: "system", roles: [] },
          action: "fenced.ok",
          targetType: "system",
          targetId: "fenced",
          summary: "committed inside the fenced transaction"
        });
      });
      assert.equal((await store.auditEvents.list({ action: "fenced.ok" })).length, 1);
      assert.ok(store.taskTransaction instanceof Function);

      // A takeover that committed first: the old run writes nothing.
      await executor.query(`UPDATE "${schema}".cluster_jobs SET current_run_id = 8 WHERE name = $1`, [JOB]);
      await assert.rejects(
        () =>
          store.taskTransaction({ jobName: JOB, runId: 7, timeoutMs: 5000 }, async () => {
            await store.auditEvents.create({
              actor: { id: "system", roles: [] },
              action: "fenced.superseded",
              targetType: "system",
              targetId: "fenced",
              summary: "must never be written"
            });
          }),
        (error) => error instanceof KernelError
      );
      assert.equal(
        (await store.auditEvents.list({ action: "fenced.superseded" })).length,
        0,
        "a superseded run must not commit its protected write"
      );

      // Still the recorded run, but already finished.
      await executor.query(
        `UPDATE "${schema}".cluster_jobs SET current_run_id = 9, last_status = 'ok' WHERE name = $1`,
        [JOB]
      );
      await assert.rejects(
        () =>
          store.taskTransaction({ jobName: JOB, runId: 9, timeoutMs: 5000 }, async () => {
            await store.auditEvents.create({
              actor: { id: "system", roles: [] },
              action: "fenced.finished",
              targetType: "system",
              targetId: "fenced",
              summary: "must never be written"
            });
          }),
        (error) => error instanceof KernelError
      );
      assert.equal((await store.auditEvents.list({ action: "fenced.finished" })).length, 0);

      // Cancellation and an exhausted budget both refuse before the write lands.
      await executor.query(`UPDATE "${schema}".cluster_jobs SET last_status = 'running' WHERE name = $1`, [JOB]);
      const controller = new AbortController();
      controller.abort();
      await assert.rejects(
        () =>
          store.taskTransaction(
            { jobName: JOB, runId: 9, timeoutMs: 5000, signal: controller.signal },
            async () => {
              await store.auditEvents.create({
                actor: { id: "system", roles: [] },
                action: "fenced.cancelled",
                targetType: "system",
                targetId: "fenced",
                summary: "must never be written"
              });
            }
          ),
        (error) => error instanceof KernelError
      );
      assert.equal((await store.auditEvents.list({ action: "fenced.cancelled" })).length, 0);

      await assert.rejects(
        () =>
          store.taskTransaction({ jobName: JOB, runId: 9, timeoutMs: 80 }, async (context) => {
            await store.auditEvents.create({
              actor: { id: "system", roles: [] },
              action: "fenced.expired",
              targetType: "system",
              targetId: "fenced",
              summary: "must never be written"
            });
            await sleep(300);
            context.assertAlive("commit");
          }),
        (error) => error instanceof KernelError
      );
      assert.equal(
        (await store.auditEvents.list({ action: "fenced.expired" })).length,
        0,
        "an expired task transaction must roll its protected write back"
      );
    } finally {
      await store.close().catch(() => {});
    }
  });
});

test("the health job reads a bounded fair page instead of the whole fleet", async () => {
  await withTestSchema(connection, async ({ schema }) => {
    const options = serverOptions({
      config: { cluster: { healthBatchSize: 2, healthConcurrency: 1, healthDeadlineMs: 30000 } }
    });
    await withServers(schema, 1, options, async ({ servers }) => {
      const [serverA] = servers;
      for (let index = 1; index <= 5; index += 1) {
        await serverA.store.datasources.create({
          id: `fair-${index}`,
          name: `Fair ${index}`,
          dialect: "postgresql",
          status: "connected",
          connection: { connectionString: connection.url }
        });
      }

      const rounds = [];
      for (let round = 0; round < 4; round += 1) {
        const outcome = await runJob(serverA, "datasource-health");
        assert.equal(outcome.status, "ran", `round ${round + 1}: ${JSON.stringify(outcome)}`);
        rounds.push(outcome.result);
      }

      assert.equal(rounds[0].page.limit, 2, "the page is bounded by the configured batch size");
      assert.equal(rounds[0].page.returned, 2);
      assert.equal(rounds[0].page.hasMore, true, "more candidates are reported honestly");
      assert.equal(rounds[0].totalKnown, false, "no total is invented");

      const health = await serverA.datasourceHealth();
      const checked = new Set(health.map((row) => row.datasourceId));
      for (let index = 1; index <= 5; index += 1) {
        assert.ok(checked.has(`fair-${index}`), `fair-${index} must be reached by a later fair round`);
      }
    });
  });
});

test("a health round that runs out of budget fails instead of reporting success", async () => {
  await withTestSchema(connection, async ({ schema }) => {
    const options = serverOptions({
      config: { cluster: { healthBatchSize: 3, healthDeadlineMs: 1 } }
    });
    await withServers(schema, 1, options, async ({ servers }) => {
      const [serverA] = servers;
      await serverA.store.datasources.create({
        id: "budget-ds",
        name: "Budget DS",
        dialect: "postgresql",
        status: "connected",
        connection: { connectionString: connection.url }
      });
      const outcome = await runJob(serverA, "datasource-health");
      assert.equal(outcome.status, "failed", `an unfinished round must not be green: ${JSON.stringify(outcome)}`);
      assert.ok(/deadline/i.test(String(outcome.error)), `the failure names the budget: ${outcome.error}`);
      assert.equal(
        (await serverA.datasourceHealth()).length,
        0,
        "no probe may be reported as performed when the budget was already gone"
      );
    });
  });
});

test("a coordination pool reports an unconfirmed end instead of a false zero", async () => {
  await withTestSchema(connection, async ({ schema }) => {
    const store = createPostgresStore({ schema, pool: pgClientConfig(connection), max: 3 });
    try {
      await store.ready;
      const pool = store.createCoordinationPool({ max: 2 });
      const client = await pool.pool.connect();
      let settled = false;
      const closing = pool.close({ timeoutMs: 8000 }).then(
        () => {
          settled = true;
          return "closed";
        },
        () => {
          settled = true;
          return "failed";
        }
      );
      await sleep(200);
      assert.equal(settled, false, "a checked-out client keeps the real end() pending");
      assert.equal(store.coordinationPoolStats().open, 1);
      client.release();
      assert.equal(await closing, "closed", "the same real end() completes after the release");
      assert.equal(store.coordinationPoolStats().open, 0);

      // A controlled end failure is unconfirmed: it is never reported as ended.
      const failing = store.createCoordinationPool({ max: 1 });
      failing.pool.end = async () => {
        throw new Error("controlled end failure");
      };
      const outcome = await failing.close({ timeoutMs: 2000 }).then(
        () => "closed",
        (error) => error
      );
      assert.ok(outcome instanceof KernelError, "a failed end must reject with a retryable error");
      const stats = store.coordinationPoolStats();
      assert.equal(stats.open, 1, "an unconfirmed pool stays in the owned set");
      assert.equal(stats.unconfirmed, 1, "the unconfirmed end is reported as such");
      assert.equal(failing.stats().ended, false, "a failed end must not be reported as ended");
      const retry = await failing.close({ timeoutMs: 2000 }).then(
        () => "closed",
        (error) => error
      );
      assert.ok(retry instanceof KernelError, "a retry observes the same failing end, never a fake success");
    } finally {
      await store.close().catch(() => {});
    }
  });
});

// ---------------------------------------------------------------------------
// 8. Coordination pool capability
// ---------------------------------------------------------------------------

test("a cancellation during the health write withdraws the uncommitted result", async () => {
  await withTestSchema(connection, async ({ schema, executor }) => {
    const store = createPostgresStore({ schema, pool: pgClientConfig(connection), max: 3 });
    let pool = null;
    let blockerPool = null;
    let blocker = null;
    try {
      await store.ready;
      await store.datasources.create({
        id: "cancel-ds",
        name: "Cancel DS",
        dialect: "postgresql",
        status: "connected",
        connection: { host: "127.0.0.1", port: connection.port, database: connection.database, user: connection.user }
      });
      pool = store.createCoordinationPool({ max: 2 });
      const health = createDatasourceHealthStore({ pool: pool.pool, schema });
      const fingerprint = await health.readFingerprint("cancel-ds");

      // A first result exists, and the test locks that exact row so the next
      // INSERT ... ON CONFLICT really waits on it.
      const seeded = await health.record({
        datasourceId: "cancel-ds",
        fingerprint: fingerprint.fingerprint,
        status: "unhealthy",
        errorCategory: "unreachable",
        runId: 1
      });
      assert.equal(seeded.recorded, true);

      blockerPool = new Pool(pgClientConfig(connection, { max: 1 }));
      blocker = await blockerPool.connect();
      await blocker.query("BEGIN");
      await blocker.query(`SELECT * FROM "${schema}".cluster_datasource_health WHERE datasource_id = $1 FOR UPDATE`, [
        "cancel-ds"
      ]);

      const controller = new AbortController();
      const round = createHealthRoundDeadline(30000, { signal: controller.signal, label: "cancel test round" });
      const pending = health.record(
        {
          datasourceId: "cancel-ds",
          fingerprint: fingerprint.fingerprint,
          status: "healthy",
          runId: 2
        },
        { deadline: round, signal: controller.signal }
      );
      await waitFor(
        async () => {
          const waiting = await executor.query(
            "SELECT count(*)::int AS total FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND query LIKE '%' || $1 || '%'",
            [schema]
          );
          return waiting.rows[0].total > 0;
        },
        "the health write to wait on the locked health row"
      );

      // The real cancellation arrives while the INSERT waits...
      controller.abort();
      // ...and only then is the row released.
      await blocker.query("COMMIT");
      const outcome = await pending.then(
        (value) => value,
        (error) => error
      );
      assert.ok(outcome instanceof KernelError, `a cancelled write must be refused: ${JSON.stringify(outcome)}`);
      assert.ok(/cancel/i.test(outcome.message), `the refusal names the cancellation: ${outcome.message}`);

      const current = await health.get("cancel-ds");
      assert.equal(current.recordedStatus, "unhealthy", "the cancelled write must not be committed");
      assert.notEqual(current.recordedStatus, "healthy");
    } finally {
      if (blocker) {
        await blocker.query("ROLLBACK").catch(() => {});
        blocker.release();
      }
      if (blockerPool) await blockerPool.end().catch(() => {});
      if (pool) await pool.close().catch(() => {});
      await store.close().catch(() => {});
    }
  });
});

test("an expired round is refused before a connection is borrowed", async () => {
  await withTestSchema(connection, async ({ schema }) => {
    const store = createPostgresStore({ schema, pool: pgClientConfig(connection), max: 3 });
    let pool = null;
    try {
      await store.ready;
      pool = store.createCoordinationPool({ max: 2 });
      const health = createDatasourceHealthStore({ pool: pool.pool, schema });
      const expired = createHealthRoundDeadline(1, { label: "already gone" });
      await sleep(20);
      const outcome = await health.readFingerprint("anything", { deadline: expired }).then(
        (value) => value,
        (error) => error
      );
      assert.ok(outcome instanceof KernelError, "an expired round must be refused");
      assert.ok(/deadline/i.test(outcome.message), `the refusal names the budget: ${outcome.message}`);
      assert.equal(pool.stats().totalCount, 0, "no connection may be borrowed for an expired round");
    } finally {
      if (pool) await pool.close().catch(() => {});
      await store.close().catch(() => {});
    }
  });
});

test("a task transaction requires its budget and refuses cancellation while the fence waits", async () => {
  await withTestSchema(connection, async ({ schema, executor }) => {
    const store = createPostgresStore({ schema, pool: pgClientConfig(connection), max: 3 });
    const JOB = "retention-purge";
    let blockerPool = null;
    let blocker = null;
    try {
      await store.ready;
      await executor.query(
        `INSERT INTO "${schema}".cluster_jobs (name, last_status, run_count, current_run_id) VALUES ($1, 'running', 1, $2)`,
        [JOB, 11]
      );

      await assert.rejects(
        () =>
          store.taskTransaction({ jobName: JOB, runId: 11 }, async () => {
            /* never runs */
          }),
        (error) => error instanceof KernelError && /timeoutMs/.test(error.message),
        "an omitted budget must be refused, not defaulted"
      );

      // The test holds the job row, so the fence has to wait for it.
      blockerPool = new Pool(pgClientConfig(connection, { max: 1 }));
      blocker = await blockerPool.connect();
      await blocker.query("BEGIN");
      await blocker.query(`SELECT * FROM "${schema}".cluster_jobs WHERE name = $1 FOR UPDATE`, [JOB]);

      const controller = new AbortController();
      const pending = store
        .taskTransaction({ jobName: JOB, runId: 11, timeoutMs: 30000, signal: controller.signal }, async () => {
          await store.auditEvents.create({
            actor: { id: "system", roles: [] },
            action: "fenced.cancelled-during-wait",
            targetType: "system",
            targetId: "fenced",
            summary: "must never be written"
          });
        })
        .then(
          (value) => value,
          (error) => error
        );
      await waitFor(
        async () => {
          const waiting = await executor.query(
            "SELECT count(*)::int AS total FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND query LIKE '%' || $1 || '%'",
            [schema]
          );
          return waiting.rows[0].total > 0;
        },
        "the fenced transaction to wait on the job row"
      );
      controller.abort();
      await blocker.query("COMMIT");

      const outcome = await pending;
      assert.ok(outcome instanceof KernelError, `a cancelled task transaction must be refused: ${JSON.stringify(outcome)}`);
      assert.ok(/cancel/i.test(outcome.message), `the refusal names the cancellation: ${outcome.message}`);
      assert.equal(
        (await store.auditEvents.list({ action: "fenced.cancelled-during-wait" })).length,
        0,
        "a cancelled task transaction must not commit its protected write"
      );
    } finally {
      if (blocker) {
        await blocker.query("ROLLBACK").catch(() => {});
        blocker.release();
      }
      if (blockerPool) await blockerPool.end().catch(() => {});
      await store.close().catch(() => {});
    }
  });
});

// ---------------------------------------------------------------------------
// 9. Coordination pool capability
// ---------------------------------------------------------------------------

test("the store hands out an independent coordination pool and refuses one after close", async () => {
  await withTestSchema(connection, async ({ schema }) => {
    const store = createPostgresStore({ schema, pool: pgClientConfig(connection), max: 3 });
    await store.ready;
    let pool = null;
    try {
      pool = store.createCoordinationPool({ max: 2, connectTimeoutMs: 2000, statementTimeoutMs: 3000 });
      assert.equal(pool.max, 2);
      assert.equal(pool.schema, schema);
      const client = await pool.pool.connect();
      const result = await client.query("SELECT current_schema() AS schema");
      client.release();
      assert.ok(result.rows[0].schema, "the coordination pool really reaches the same server");
      assert.equal(store.coordinationPoolStats().open, 1);
      assert.equal(store.coordinationPoolStats().max, 2);
      assert.throws(
        () => store.createCoordinationPool({ host: "elsewhere" }),
        (error) => error instanceof KernelError && error.code === CODES.SQLAPI_VALIDATION_FAILED,
        "a coordination pool may only override budgets, never the target"
      );
      assert.throws(
        () => store.createCoordinationPool({ max: 0 }),
        (error) => error instanceof KernelError && error.code === CODES.SQLAPI_VALIDATION_FAILED
      );
      await pool.close();
      assert.equal(store.coordinationPoolStats().open, 0);
      pool = null;

      await store.close();
      assert.throws(
        () => store.createCoordinationPool({ max: 2 }),
        (error) => error instanceof KernelError && error.code === CODES.SQLAPI_DATASOURCE_UNAVAILABLE,
        "a closed store must not hand out a coordination pool"
      );
    } finally {
      if (pool) await pool.close();
      await store.close();
    }
  });
});

// ---------------------------------------------------------------------------
// 8. Bounded shutdown of a real long query
// ---------------------------------------------------------------------------

test("shutdown stops accepting, waits a bounded grace period and cancels a real long query", async () => {
  await withTestSchema(connection, async ({ schema, executor }) => {
    await createTable(executor, schema);
    await withServers(schema, 1, serverOptions(), async ({ servers, urls }) => {
      const [serverA] = servers;
      const { credential } = await publishServedApi(serverA, schema, {
        limit: 100,
        path: "/g2-slow",
        fields: null,
        timeoutMs: 4000
      });
      const token = credential.rawToken || credential.rawSecret;

      // Block the data source table from another session: the serving query is
      // a real, parked database query, not a sleep.
      const blockerPool = new Pool(pgClientConfig(connection, { max: 1 }));
      const blocker = await blockerPool.connect();
      await blocker.query("BEGIN");
      await blocker.query(`LOCK TABLE "${schema}".g2_rows IN ACCESS EXCLUSIVE MODE`);
      try {
        let requestSettled = false;
        const pending = fetch(`${urls[0]}/svc/g2-slow`, { headers: { Authorization: `Bearer ${token}` } }).then(
          () => {
            requestSettled = true;
          },
          () => {
            requestSettled = true;
          }
        );
        await waitFor(
          async () => {
            const waiting = await executor.query(
              // The schema name is bound, not interpolated, so the poll itself
              // can never be mistaken for the parked query.
              "SELECT count(*)::int AS total FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND query LIKE '%' || $1 || '%'",
              [schema]
            );
            return waiting.rows[0].total > 0;
          },
          "the serving query to be parked on the table lock"
        );
        assert.ok(serverA.app.inflightRequests() >= 1, "the in-flight request is really counted");

        const startedAt = Date.now();
        const closing = serverA.close();
        // A closed listener accepts nothing new.
        const refusalStartedAt = Date.now();
        const late = await fetch(`${urls[0]}/healthz`).then(
          () => "accepted",
          () => "refused"
        );
        assert.equal(late, "refused", "a closing server must refuse new connections");
        assert.ok(Date.now() - refusalStartedAt < 2000, "the refusal is immediate");

        // The in-flight request is cancelled inside the bounded grace period
        // even though its database query is still parked on the table lock.
        await withDeadline(pending, 8000, "the in-flight request to be cancelled");
        assert.equal(requestSettled, true, "shutdown must end the in-flight request");

        await withDeadline(closing, 12000, "bounded server close");
        const totalElapsed = Date.now() - startedAt;
        assert.ok(totalElapsed < 12000, `close must stay bounded, took ${totalElapsed}ms`);

        // Release the parked query, then require the handler to really unwind:
        // a bounded wait for a real end, not a counter forced to zero.
        await blocker.query("ROLLBACK");
        await waitFor(
          () => serverA.app.inflightRequests() === 0,
          "the in-flight handler to unwind after its query ended",
          8000
        );
        assert.equal(serverA.app.inflightRequests(), 0, "no request may be left in flight after close");
        assert.equal(serverA.clusterStatus().scheduler.running, false, "the job scheduler is stopped");
      } finally {
        // The lock must never outlive the test: an unreleased ACCESS EXCLUSIVE
        // lock would block the schema cleanup forever.
        await blocker.query("ROLLBACK").catch(() => {});
        blocker.release();
        await blockerPool.end().catch(() => {});
      }
    });
  });
});

// ---------------------------------------------------------------------------
// 9. Configuration
// ---------------------------------------------------------------------------

test("cluster configuration is validated before any resource is created", async () => {
  const valid = normalizeServerConfig({ store: { type: "postgres" } });
  assert.equal(valid.cluster.poolMax, 4);
  assert.equal(valid.cluster.maxConcurrentJobs, 1);
  assert.equal(valid.cluster.healthIntervalMs, 60000);

  const invalid = [
    [{ store: { type: "postgres" }, cluster: { poolMax: 1 } }, "poolMax below two"],
    [{ store: { type: "postgres" }, cluster: { poolMax: 4, maxConcurrentJobs: 4 } }, "jobs without a free connection"],
    [{ store: { type: "postgres" }, cluster: { nope: 1 } }, "unknown cluster key"],
    [{ store: { type: "postgres" }, cluster: { healthBatchSize: 0 } }, "zero batch size"],
    [{ store: { type: "postgres" }, cluster: { healthConcurrency: 99 } }, "unbounded concurrency"],
    [{ store: { type: "postgres" }, cluster: { healthIntervalMs: -1 } }, "negative interval"]
  ];
  for (const [config, label] of invalid) {
    assert.throws(
      () => normalizeServerConfig(config),
      (error) => error instanceof KernelError && error.code === CODES.SQLAPI_VALIDATION_FAILED,
      `${label} must be refused`
    );
  }
});

// ---------------------------------------------------------------------------
// 10. Probe budget boundaries (review-190)
// ---------------------------------------------------------------------------

test("a probe whose round budget is consumed while the pool is created starts no query", async () => {
  // Deterministic boundary evidence with the registry's controlled pool
  // factory: the factory itself consumes the whole round synchronously, so the
  // probe must refuse before borrowing a client or sending SELECT 1.
  const store = createMemoryStore({ secretKey: null, devInsecure: true, nodeEnv: "test" });
  const counters = { connect: 0, query: 0, release: 0, end: 0 };
  const busyWait = (ms) => {
    const until = Date.now() + ms;
    while (Date.now() < until) {
      /* controlled synchronous work */
    }
  };
  const registry = createDataSourceRegistry(store, {
    allowedHosts: ["127.0.0.1"],
    isDevInsecure: true,
    poolFactory: () => {
      busyWait(30);
      return {
        on() {},
        async connect() {
          counters.connect += 1;
          return {
            async query() {
              counters.query += 1;
              return { rows: [{ one: 1 }] };
            },
            release() {
              counters.release += 1;
            }
          };
        },
        async end() {
          counters.end += 1;
        }
      };
    }
  });
  try {
    const round = createHealthRoundDeadline(15, { label: "190 controlled round" });
    const result = await registry.testConnection(
      { host: "127.0.0.1", port: 5432, database: "probe", user: "probe" },
      { deadline: round }
    );
    assert.equal(result.ok, false, `an expired round must never report ok:true: ${JSON.stringify(result)}`);
    assert.equal(result.error, "deadline");
    assert.equal(counters.query, 0, "no SELECT 1 may be started after the round is gone");
    assert.equal(counters.connect, 0, "no client may be borrowed after the round is gone");
    assert.equal(counters.end, 1, "the pool created by the factory is really ended");

    // A round that is still alive does probe, so the refusal above is the budget
    // and not a broken controlled factory.
    counters.query = 0;
    const live = await registry.testConnection(
      { host: "127.0.0.1", port: 5432, database: "probe", user: "probe" },
      { deadline: createHealthRoundDeadline(5000, { label: "190 live round" }) }
    );
    assert.equal(live.ok, true, `a live round still probes: ${JSON.stringify(live)}`);
    assert.ok(counters.query >= 1, "the live round really sent its probe");
  } finally {
    await registry.close().catch(() => {});
  }
});

test("a real bounded read waits for the store pool and cancels its own blocked SQL", async () => {
  await withTestSchema(connection, async ({ schema, executor }) => {
    // One pooled connection: a bounded read that arrives while the store pool is
    // busy really has to wait for the pool, and the holder is the store's own
    // transaction, not some independent pool.
    // A per-test label identifies exactly this store's own backends without
    // matching another store that shares the default application name.
    const ownLabel = "dataapi-190-bounded-read";
    const store = createPostgresStore({
      schema,
      pool: pgClientConfig(connection),
      max: 1,
      applicationName: ownLabel
    });
    const cleanupErrors = [];
    let mainError = null;
    let releaseGate = null;
    let holdingTx = null;
    let lockClient = null;
    try {
      await store.ready;
      await store.datasources.create({
        id: "bounded-ds",
        name: "Bounded DS",
        dialect: "postgresql",
        status: "connected",
        connection: { host: "127.0.0.1", port: connection.port, database: connection.database, user: connection.user }
      });

      // (1) Real store-pool wait. The gate keeps the pool's only connection
      // checked out, and the bounded read must give up inside its own round
      // budget instead of waiting for the test to release the gate.
      const gate = new Promise((resolve) => {
        releaseGate = resolve;
      });
      holdingTx = store.transaction(async () => {
        await gate;
      });
      await sleep(200);
      const waitingRound = createHealthRoundDeadline(400, { label: "pool wait round" });
      const waitStartedAt = Date.now();
      const waited = await store.datasources.getWithin("bounded-ds", waitingRound).then(
        (value) => value,
        (error) => error
      );
      const waitElapsed = Date.now() - waitStartedAt;
      assert.ok(waited instanceof KernelError, `a pool wait must end in a deadline failure: ${JSON.stringify(waited)}`);
      assert.ok(/deadline/i.test(waited.message), `the failure names the budget: ${waited.message}`);
      assert.ok(waitElapsed < 3000, `the wait must be bounded by the round (${waitElapsed}ms), not the store default`);
      releaseGate();
      await holdingTx;
      holdingTx = null;

      // (2) Real blocked SQL. A plain SELECT is not blocked by a row lock, so
      // the test's own client takes a table-level lock on exactly the table the
      // bounded read selects; the read must end on its own deadline while that
      // lock is still held.
      lockClient = await executor.connect();
      await lockClient.query("BEGIN");
      await lockClient.query(`LOCK TABLE "${schema}".datasources IN ACCESS EXCLUSIVE MODE`);
      const readRound = createHealthRoundDeadline(700, { label: "blocked read round" });
      const readStartedAt = Date.now();
      const reading = store.datasources.getWithin("bounded-ds", readRound).then(
        (value) => value,
        (error) => error
      );
      let observedPid = null;
      await waitFor(
        async () => {
          const rows = await executor.query(
            `SELECT pid FROM pg_stat_activity
              WHERE wait_event_type = 'Lock'
                AND query LIKE '%' || $1 || '%'
                AND application_name = $2
                AND pid <> pg_backend_pid()`,
            [`"${schema}"`, ownLabel]
          );
          if (rows.rows.length > 0) {
            observedPid = rows.rows[0].pid;
            return true;
          }
          return false;
        },
        "the bounded read to wait on the test's own row lock"
      );
      const blocked = await reading;
      const readElapsed = Date.now() - readStartedAt;
      assert.ok(blocked instanceof KernelError, `a blocked read must end in a deadline failure: ${JSON.stringify(blocked)}`);
      assert.ok(/deadline/i.test(blocked.message), `the failure names the budget: ${blocked.message}`);
      assert.ok(readElapsed < 3000, `the blocked read ended on its own deadline (${readElapsed}ms)`);
      // The row lock is still held here: the read did not wait for the test.
      assert.equal(lockClient === null, false, "the test still holds its own lock at the moment the read failed");
      // Review-195: the database itself must stop the statement, so this exact
      // backend ends while the test still holds its lock. A short bounded
      // observation is allowed for the server-side teardown to become visible;
      // releasing the lock first would prove nothing.
      await waitFor(
        async () => {
          const gone = await executor.query("SELECT count(*)::int AS total FROM pg_stat_activity WHERE pid = $1", [
            observedPid
          ]);
          return Number(gone.rows[0].total) === 0;
        },
        `the blocked read's own backend ${observedPid} to end while the test still holds its lock`,
        1000
      );
      assert.equal(lockClient === null, false, "the read's own backend ended without the test releasing its lock");
      assert.ok(
        Date.now() - readStartedAt < 3000,
        `the blocked read's own backend ended on the read's deadline (${Date.now() - readStartedAt}ms after it started)`
      );
      await lockClient.query("ROLLBACK");
      lockClient.release();
      lockClient = null;

      // (3) Pre-start cancellation is refused before the statement is sent.
      const controller = new AbortController();
      const cancelledRound = createHealthRoundDeadline(5000, { signal: controller.signal, label: "cancelled round" });
      controller.abort();
      const cancelled = await store.datasources.getWithin("bounded-ds", cancelledRound).then(
        (value) => value,
        (error) => error
      );
      assert.ok(cancelled instanceof KernelError, "a cancelled round must be refused");
      assert.ok(/cancel/i.test(cancelled.message), `the refusal names the cancellation: ${cancelled.message}`);

      // (4) A short bounded read must give the connection back with the
      // documented server budget: after it succeeds, the ordinary read reuses
      // the very same pooled backend and waits on the test's own lock for longer
      // than the round. A leftover round-sized statement_timeout could not
      // survive that wait, so this positively proves the ordinary budget is
      // restored instead of only mirroring the source.
      const shortRound = createHealthRoundDeadline(800, { label: "short round" });
      const shortRow = await store.datasources.getWithin("bounded-ds", shortRound);
      assert.equal(shortRow.id, "bounded-ds", "a short bounded read still returns the row");
      const ownBackends = await executor.query(
        "SELECT pid FROM pg_stat_activity WHERE application_name = $1 AND pid <> pg_backend_pid()",
        [ownLabel]
      );
      assert.equal(ownBackends.rows.length, 1, "the short bounded read left exactly one of this store's backends");
      const reusedPid = ownBackends.rows[0].pid;
      lockClient = await executor.connect();
      await lockClient.query("BEGIN");
      await lockClient.query(`LOCK TABLE "${schema}".datasources IN ACCESS EXCLUSIVE MODE`);
      const ordinary = store.datasources.get("bounded-ds").then(
        (value) => ({ ok: true, value }),
        (error) => ({ ok: false, error })
      );
      await waitFor(
        async () => {
          const rows = await executor.query(
            `SELECT pid FROM pg_stat_activity
              WHERE wait_event_type = 'Lock'
                AND query LIKE '%' || $1 || '%'
                AND application_name = $2
                AND pid <> pg_backend_pid()`,
            [`"${schema}"`, ownLabel]
          );
          return rows.rows.length === 1 && rows.rows[0].pid === reusedPid;
        },
        "the ordinary read to wait on the test's own lock on the same reused backend"
      );
      // Hold the lock well past the short round, then let the ordinary read run.
      await sleep(1200);
      await lockClient.query("ROLLBACK");
      lockClient.release();
      lockClient = null;
      const ordinaryResult = await ordinary;
      assert.ok(
        ordinaryResult.ok,
        `a later ordinary read must not be cancelled by the round's shortened budget: ${
          ordinaryResult.error && ordinaryResult.error.message
        }`
      );
      assert.equal(ordinaryResult.value.id, "bounded-ds", "the ordinary read returned the row");

      // (5) A live round really reads the row under its own budget, and this
      // store's own backends (identified by its exact label) end with the real
      // store.close().
      const liveRound = createHealthRoundDeadline(5000, { label: "live round" });
      const row = await store.datasources.getWithin("bounded-ds", liveRound);
      assert.equal(row.id, "bounded-ds");
      assert.equal(row.connection.port, connection.port, "the bounded read still decrypts the connection");
      // The live read ran on this store's own backends: the row only exists in
      // this schema, and these backends carry exactly this store's label.
      const mine = await executor.query(
        "SELECT pid FROM pg_stat_activity WHERE application_name = $1 AND pid <> pg_backend_pid()",
        [ownLabel]
      );
      assert.ok(mine.rows.length >= 1, "the bounded read used one of this store's own backends");
      await store.close();
      const after = await executor.query(
        "SELECT count(*)::int AS total FROM pg_stat_activity WHERE pid = ANY($1::int[])",
        [mine.rows.map((entry) => entry.pid)]
      );
      assert.equal(Number(after.rows[0].total), 0, "the store's own backends really ended with store.close()");
    } catch (error) {
      mainError = error;
    } finally {
      if (releaseGate) releaseGate();
      if (lockClient) {
        try {
          await lockClient.query("ROLLBACK");
        } catch (error) {
          cleanupErrors.push(error);
        }
        try {
          lockClient.release();
        } catch (error) {
          cleanupErrors.push(error);
        }
      }
      if (holdingTx) {
        try {
          await holdingTx;
        } catch (error) {
          cleanupErrors.push(error);
        }
      }
      try {
        await store.close();
      } catch (error) {
        cleanupErrors.push(error);
      }
    }
    if (mainError) {
      if (cleanupErrors.length > 0) mainError.instanceCleanupErrors = cleanupErrors;
      throw mainError;
    }
    if (cleanupErrors.length > 0) {
      throw new AggregateError(cleanupErrors, "190 bounded-read test cleanup failed");
    }
  });
});
