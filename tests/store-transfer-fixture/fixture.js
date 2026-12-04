"use strict";

/**
 * Review-150: reusable real service transfer fixture.
 *
 * Builds a real Studio service (published API, approval, consumer, dapi
 * credential, binding, accounts, audit) over a real SQLite or PostgreSQL store,
 * runs one real HTTP invocation against an isolated business table in the
 * current test PostgreSQL, and leaves over-100 controlled history in the
 * invocation and audit collections.
 *
 * This module only prepares and verifies the fixture. It never performs the
 * formal migrate/restore and never claims that migration works.
 *
 * Public surface (for review-107 to import):
 *   buildTransferFixture({ kind, schema?, sqliteFile?, secretKey, connection, history? })
 *   withTransferFixture(options, run)
 *   closeTransferFixture(fixture)
 *   compareSnapshots(expected, actual, { sourceCrypto, targetCrypto })
 *   COLLECTIONS / HISTORY / TRANSFER_FIXTURE / ADMIN_ACTOR / REVIEWER_ACTOR
 *
 * The returned fixture carries the store, the listening server, the reusable
 * API definition, the in-memory consumer credential, the exported source
 * snapshot and a safe `expected` summary. No raw token or connection password
 * is written to a file or logged here.
 */

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const { createStudioServer } = require("../../src/server");
const { createSqliteStore } = require("../../src/server/store/sqlite");
const { createPostgresStore } = require("../../src/server/store/postgres");
const { createSecretBox } = require("../../src/server/store/crypto");
const { COLLECTIONS } = require("../../src/server/store/snapshot");
const { ROLES } = require("../../src/kernel/roles");
const { pgClientConfig, randomSchemaName } = require("../integration/helpers/postgres");
const { compareSnapshots } = require("./compare");

const HISTORY = 120;

// The server and the PostgreSQL store close their own resources with an
// internal budget (5000ms and 40000ms). These outer bounds are those budgets
// plus a bounded margin; they never enlarge the resources' own budgets.
const SERVER_CLOSE_OUTER_BUDGET_MS = 15000;
const STORE_CLOSE_OUTER_BUDGET_MS = 45000;
const ADMIN_CONNECT_TIMEOUT_MS = 15000;
const ADMIN_STATEMENT_TIMEOUT_MS = 15000;
const ADMIN_LOCK_TIMEOUT_MS = 5000;
const ADMIN_SQL_BUDGET_MS = 20000;
const ADMIN_END_BUDGET_MS = 15000;
const HTTP_BUDGET_MS = 20000;

const TRANSFER_FIXTURE = Object.freeze({
  team: "platform",
  apiId: "transfer-fixture-api",
  apiPath: "/transfer-fixture-accounts",
  apiName: "Transfer Fixture Accounts",
  dataSourceId: "transfer-fixture-ds",
  consumerId: "transfer-fixture-consumer",
  adminId: "transfer-fixture-admin",
  reviewerId: "transfer-fixture-reviewer",
  businessTable: "transfer_fixture_accounts",
  // The business column is a real PostgreSQL `numeric`; node-postgres returns
  // numeric as a STRING, so the expected value keeps that real type instead of
  // coercing the served output. The transfer/restore comparison must observe
  // the same string type before and after migration.
  businessRows: Object.freeze([
    Object.freeze({ customer_id: "c-1", balance: "1000" }),
    Object.freeze({ customer_id: "c-2", balance: "2000" })
  ])
});

const ADMIN_ACTOR = Object.freeze({
  id: TRANSFER_FIXTURE.adminId,
  roles: [ROLES.PLATFORM_ADMIN, ROLES.API_ADMIN, ROLES.DEVELOPER_OWNER, ROLES.REVIEWER],
  team: TRANSFER_FIXTURE.team
});
const REVIEWER_ACTOR = Object.freeze({
  id: TRANSFER_FIXTURE.reviewerId,
  roles: [ROLES.REVIEWER, ROLES.PLATFORM_ADMIN],
  team: TRANSFER_FIXTURE.team
});

function describeError(error) {
  return error && error.stack ? error.stack : String(error);
}

/** Bounded wait with a referenced timer. */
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

function historyAt(index) {
  return new Date(Date.UTC(2026, 0, 1, 0, 0, index % 60, index)).toISOString();
}

/**
 * One referenced total deadline covers the request AND reading the response
 * body. On expiry the request is actively aborted (AbortController), so no
 * fetch is left running, and the timer is always cleared.
 */
async function requestJson(url, { method = "GET", token, body, label } = {}) {
  const requestLabel = label || "fixture http request";
  const controller = new AbortController();
  let timer = null;
  const deadline = new Promise((_resolve, reject) => {
    timer = setTimeout(() => {
      const error = new Error(`${requestLabel} did not complete within ${HTTP_BUDGET_MS}ms`);
      error.timedOut = true;
      reject(error);
      controller.abort();
    }, HTTP_BUDGET_MS);
  });

  const work = (async () => {
    const headers = {};
    if (token) headers.Authorization = `Bearer ${token}`;
    if (body !== undefined) headers["Content-Type"] = "application/json";
    const response = await fetch(url, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: controller.signal
    });
    const text = await response.text();
    let json = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      json = null;
    }
    return { status: response.status, json, text };
  })();
  // The losing side of the race must never surface as an unhandled rejection.
  work.catch(() => {});

  try {
    return await Promise.race([work, deadline]);
  } finally {
    clearTimeout(timer);
  }
}

function createAdminPool(connection, max = 4) {
  const { Pool } = require("pg");
  return new Pool(
    pgClientConfig(connection, {
      max,
      connectionTimeoutMillis: ADMIN_CONNECT_TIMEOUT_MS,
      statement_timeout: ADMIN_STATEMENT_TIMEOUT_MS,
      lock_timeout: ADMIN_LOCK_TIMEOUT_MS,
      idle_in_transaction_session_timeout: ADMIN_STATEMENT_TIMEOUT_MS,
      application_name: "dataapi-transfer-fixture"
    })
  );
}

function adminQuery(pool, text, params, label) {
  return withDeadline(pool.query(text, params), ADMIN_SQL_BUDGET_MS, label);
}

function definitionFor(businessSchema) {
  return {
    api: {
      name: TRANSFER_FIXTURE.apiName,
      description: "transfer fixture business table",
      path: TRANSFER_FIXTURE.apiPath,
      method: "GET",
      operation: "SELECT",
      dataSource: TRANSFER_FIXTURE.dataSourceId,
      limits: { maxRows: 10, timeoutMs: 2000 }
    },
    sql: `SELECT customer_id, balance FROM "${businessSchema}"."${TRANSFER_FIXTURE.businessTable}" ORDER BY id`,
    params: [],
    fields: [
      { name: "customer_id", type: "TEXT", permission: "Allowed" },
      { name: "balance", type: "NUMERIC", permission: "Allowed" }
    ]
  };
}

async function constructFixture(options, owned) {
  const { kind, schema, sqliteFile, secretKey, connection, history = HISTORY } = options;
  if (!connection) throw new Error("buildTransferFixture requires a test PostgreSQL connection");
  if (!secretKey) throw new Error("buildTransferFixture requires a store secretKey");
  // Retained so a later retry can re-acquire its own bounded admin connection
  // to drop a schema that an unconfirmed close intentionally kept.
  owned.connection = connection;

  if (kind === "sqlite") {
    owned.dir = fs.mkdtempSync(path.join(os.tmpdir(), "dataapi-transfer-fixture-"));
    owned.sqliteFile = sqliteFile || path.join(owned.dir, "source.sqlite");
    owned.store = createSqliteStore(owned.sqliteFile, { secretKey });
  } else if (kind === "postgres") {
    owned.store = createPostgresStore({
      schema,
      pool: pgClientConfig(connection, { max: 4 }),
      crypto: createSecretBox({ secretKey })
    });
    owned.storeSchema = schema;
  } else {
    throw new Error(`buildTransferFixture: unknown kind '${kind}'`);
  }
  const store = owned.store;
  await store.ready;

  // Own, isolated business table in the current test PostgreSQL.
  owned.adminPool = createAdminPool(connection);
  owned.businessSchema = randomSchemaName("dataapi_xfer_biz");
  await adminQuery(owned.adminPool, `CREATE SCHEMA "${owned.businessSchema}"`, [], "create business schema");
  await adminQuery(
    owned.adminPool,
    `CREATE TABLE "${owned.businessSchema}"."${TRANSFER_FIXTURE.businessTable}" (id serial PRIMARY KEY, customer_id text NOT NULL, balance numeric NOT NULL)`,
    [],
    "create business table"
  );
  await adminQuery(
    owned.adminPool,
    `INSERT INTO "${owned.businessSchema}"."${TRANSFER_FIXTURE.businessTable}" (customer_id, balance) VALUES ('c-1', 1000), ('c-2', 2000)`,
    [],
    "seed business table"
  );

  // A real server over the real store.
  owned.server = createStudioServer({
    store,
    allowedHosts: options.allowedHosts || [connection.host, "127.0.0.1"]
  });
  const listening = await owned.server.listen(0, "127.0.0.1");
  const baseUrl = listening.url;
  const server = owned.server;

  // Accounts + author tokens through the identity service.
  const bootstrap = await server.identity.bootstrapAdmin({ id: TRANSFER_FIXTURE.adminId });
  await server.identity.createAccount({
    id: TRANSFER_FIXTURE.reviewerId,
    name: "Transfer Fixture Reviewer",
    roles: [ROLES.REVIEWER],
    team: TRANSFER_FIXTURE.team,
    actor: ADMIN_ACTOR
  });
  await server.identity.issueAuthorToken({
    accountId: TRANSFER_FIXTURE.reviewerId,
    name: "Transfer fixture reviewer token",
    actor: ADMIN_ACTOR
  });

  // Datasource registration through the datasource service.
  await server.datasources.register({
    id: TRANSFER_FIXTURE.dataSourceId,
    name: "Transfer fixture business PostgreSQL",
    dialect: "postgresql",
    connection: { connectionString: connection.url }
  });

  const definition = definitionFor(owned.businessSchema);

  // Publish flow: propose -> approve -> activate.
  const proposed = await server.publication.propose({
    apiId: TRANSFER_FIXTURE.apiId,
    definition,
    proposedBy: { id: TRANSFER_FIXTURE.adminId, roles: [ROLES.DEVELOPER_OWNER], team: TRANSFER_FIXTURE.team },
    actor: ADMIN_ACTOR
  });
  const candidateId = proposed.candidate.id;
  const approval = await server.publication.approve({
    candidateId,
    reviewer: { id: TRANSFER_FIXTURE.reviewerId, roles: [ROLES.REVIEWER], team: TRANSFER_FIXTURE.team },
    decision: "approve",
    actor: REVIEWER_ACTOR
  });
  const activation = await server.publication.activate({ candidateId, actor: ADMIN_ACTOR });
  if (activation && activation.stale) throw new Error("transfer fixture activation reported a stale base release");

  // Consumer, dapi credential and binding through the real management HTTP API.
  const consumerResponse = await requestJson(`${baseUrl}/manage/consumers`, {
    method: "POST",
    token: bootstrap.rawToken,
    body: {
      id: TRANSFER_FIXTURE.consumerId,
      name: "Transfer Fixture Consumer",
      kind: "system",
      team: TRANSFER_FIXTURE.team
    },
    label: "create consumer"
  });
  if (consumerResponse.status !== 200) {
    throw new Error(`transfer fixture consumer creation failed with status ${consumerResponse.status}`);
  }
  const credentialResponse = await requestJson(
    `${baseUrl}/manage/consumers/${TRANSFER_FIXTURE.consumerId}/credentials`,
    { method: "POST", token: bootstrap.rawToken, body: { name: "Transfer fixture key" }, label: "issue credential" }
  );
  if (
    credentialResponse.status !== 200 ||
    !credentialResponse.json ||
    typeof credentialResponse.json.rawSecret !== "string"
  ) {
    throw new Error(`transfer fixture credential issuance failed with status ${credentialResponse.status}`);
  }
  const consumerCredential = credentialResponse.json;
  const bindingResponse = await requestJson(`${baseUrl}/manage/bindings`, {
    method: "POST",
    token: bootstrap.rawToken,
    body: {
      consumerId: TRANSFER_FIXTURE.consumerId,
      apiId: TRANSFER_FIXTURE.apiId,
      environment: "prod",
      allowedFields: ["customer_id", "balance"]
    },
    label: "create binding"
  });
  if (bindingResponse.status !== 200 || !bindingResponse.json || !bindingResponse.json.id) {
    throw new Error(`transfer fixture binding creation failed with status ${bindingResponse.status}`);
  }

  // The real HTTP invocation that proves the fixture is genuinely servable.
  const beforeInvocations = (await store.invocations.list({ apiId: TRANSFER_FIXTURE.apiId })).length;
  const served = await requestJson(`${baseUrl}/svc${TRANSFER_FIXTURE.apiPath}`, {
    token: consumerCredential.rawSecret,
    label: "real fixture invocation"
  });
  if (served.status !== 200 || !served.json || !Array.isArray(served.json.data)) {
    throw new Error(`transfer fixture invocation failed with status ${served.status}`);
  }
  const invocationsAfterCall = await store.invocations.list({ apiId: TRANSFER_FIXTURE.apiId });
  const liveInvocations = invocationsAfterCall.filter((row) => row.channel === "http");
  if (liveInvocations.length !== 1 || invocationsAfterCall.length !== beforeInvocations + 1) {
    throw new Error("the real fixture invocation must be recorded exactly once");
  }
  const liveInvocationId = liveInvocations[0].id;

  // Controlled history so both collections carry more than 100 rows. It is
  // explicitly labelled, never a substitute for the real invocation.
  for (let index = 0; index < history; index += 1) {
    const at = historyAt(index);
    await store.invocations.create({
      id: `transfer-fixture-inv-${String(index).padStart(3, "0")}`,
      apiId: TRANSFER_FIXTURE.apiId,
      consumerId: TRANSFER_FIXTURE.consumerId,
      bindingId: bindingResponse.json.id,
      outcome: "OK",
      channel: "fixture-history",
      rowCount: 0,
      at
    });
    await store.auditEvents.create({
      id: `transfer-fixture-aud-${String(index).padStart(3, "0")}`,
      action: "transfer.fixture.history",
      targetType: "api",
      targetId: TRANSFER_FIXTURE.apiId,
      summary: `controlled history ${index}`,
      at
    });
  }

  const snapshot = await store.exportSnapshot();
  const collectionCounts = Object.fromEntries(
    COLLECTIONS.map((name) => [name, snapshot.collections[name].length])
  );

  return {
    kind,
    store,
    server,
    url: baseUrl,
    sqliteFile: owned.sqliteFile || null,
    definition,
    consumerCredential,
    businessSchema: owned.businessSchema,
    snapshot,
    expected: {
      apiId: TRANSFER_FIXTURE.apiId,
      apiPath: TRANSFER_FIXTURE.apiPath,
      dataSourceId: TRANSFER_FIXTURE.dataSourceId,
      consumerId: TRANSFER_FIXTURE.consumerId,
      accountId: TRANSFER_FIXTURE.adminId,
      reviewerId: TRANSFER_FIXTURE.reviewerId,
      candidateId,
      approvalId: approval.approval.id,
      bindingId: bindingResponse.json.id,
      credentialId: consumerCredential.credentialId,
      releaseNo: 1,
      businessSchema: owned.businessSchema,
      businessRows: TRANSFER_FIXTURE.businessRows.map((row) => ({ ...row })),
      servedRows: served.json.data.map((row) => ({ customer_id: row.customer_id, balance: row.balance })),
      liveInvocationId,
      counts: collectionCounts
    }
  };
}

async function closeOwnedResources(owned) {
  const cleanupErrors = [];

  if (owned.server) {
    const server = owned.server;
    try {
      await withDeadline(server.close(), SERVER_CLOSE_OUTER_BUDGET_MS, "fixture server close");
      // Cleared only after a real confirmed close; a failure keeps a
      // retryable record instead of dropping the reference.
      owned.server = null;
    } catch (error) {
      cleanupErrors.push(new Error(`fixture server close failed: ${describeError(error)}`, { cause: error }));
    }
  }

  if (owned.store) {
    const store = owned.store;
    try {
      await withDeadline(store.close(), STORE_CLOSE_OUTER_BUDGET_MS, "fixture store close");
      owned.store = null;
    } catch (error) {
      cleanupErrors.push(new Error(`fixture store close failed: ${describeError(error)}`, { cause: error }));
    }
  }

  // Nothing that the still-open server/store may be using is dropped while a
  // close is unconfirmed.
  const closuresConfirmed = !owned.server && !owned.store;

  // A retry after an earlier unconfirmed close must be able to re-acquire its
  // own bounded admin connection so the schema it kept can still be dropped.
  if (closuresConfirmed && owned.businessSchema && !owned.adminPool && owned.connection) {
    try {
      owned.adminPool = createAdminPool(owned.connection);
    } catch (error) {
      cleanupErrors.push(
        new Error(`fixture admin pool re-acquire failed: ${describeError(error)}`, { cause: error })
      );
    }
  }

  if (owned.adminPool) {
    const pool = owned.adminPool;
    if (closuresConfirmed && owned.businessSchema) {
      try {
        await adminQuery(pool, `DROP SCHEMA IF EXISTS "${owned.businessSchema}" CASCADE`, [], "drop business schema");
        owned.businessSchema = null;
      } catch (error) {
        cleanupErrors.push(
          new Error(`fixture business schema drop failed: ${describeError(error)}`, { cause: error })
        );
      }
    } else if (!closuresConfirmed && owned.businessSchema) {
      cleanupErrors.push(
        new Error(
          `fixture business schema ${owned.businessSchema} was kept because the server/store close was not confirmed`
        )
      );
    }
    try {
      await withDeadline(pool.end(), ADMIN_END_BUDGET_MS, "fixture admin pool end");
      owned.adminPool = null;
    } catch (error) {
      cleanupErrors.push(new Error(`fixture admin pool end failed: ${describeError(error)}`, { cause: error }));
    }
  }

  if (owned.dir) {
    if (closuresConfirmed) {
      const dir = owned.dir;
      try {
        fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
        owned.dir = null;
      } catch (error) {
        cleanupErrors.push(new Error(`fixture temp dir removal failed: ${describeError(error)}`, { cause: error }));
      }
    } else {
      cleanupErrors.push(
        new Error(`fixture temp dir ${owned.dir} was kept because the store close was not confirmed`)
      );
    }
  }

  return cleanupErrors;
}

async function buildTransferFixture(options) {
  const owned = {};
  let fixture;
  try {
    fixture = await constructFixture(options, owned);
  } catch (error) {
    const cleanupErrors = await closeOwnedResources(owned);
    if (cleanupErrors.length > 0) error.fixtureCleanupErrors = cleanupErrors;
    throw error;
  }
  // The public fixture and its close function share one ownership record.
  const handle = { ...fixture, owned };
  handle.close = () => closeTransferFixture(handle);
  return handle;
}

/** Explicit, bounded close of the resources a fixture owns. Never swallows. */
async function closeTransferFixture(fixture) {
  if (!fixture || !fixture.owned) {
    throw new Error("closeTransferFixture requires the object returned by buildTransferFixture/withTransferFixture");
  }
  const cleanupErrors = await closeOwnedResources(fixture.owned);
  if (cleanupErrors.length > 0) {
    throw new AggregateError(cleanupErrors, "closing the transfer fixture failed");
  }
}

/**
 * Builds the fixture, runs the body, then closes everything. The primary body
 * failure is preserved; cleanup failures are attached, never thrown over it.
 */
async function withTransferFixture(options, run) {
  const fixture = await buildTransferFixture(options);
  let mainError;
  let result;
  try {
    result = await run(fixture);
  } catch (error) {
    mainError = error;
  }
  const cleanupErrors = await closeOwnedResources(fixture.owned);
  if (mainError !== undefined && mainError !== null) {
    if (cleanupErrors.length > 0) mainError.fixtureCleanupErrors = cleanupErrors;
    throw mainError;
  }
  if (cleanupErrors.length > 0) {
    throw new AggregateError(cleanupErrors, "closing the transfer fixture failed");
  }
  return result;
}

module.exports = {
  ADMIN_ACTOR,
  COLLECTIONS,
  HISTORY,
  REVIEWER_ACTOR,
  TRANSFER_FIXTURE,
  buildTransferFixture,
  closeTransferFixture,
  compareSnapshots,
  createAdminPool,
  withTransferFixture
};
