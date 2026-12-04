"use strict";

/**
 * Reusable real-PostgreSQL helpers for integration and future store-contract suites.
 *
 * The PostgreSQL instance is provided out of band:
 *   - `npm run test:postgres` starts an embedded real PostgreSQL cluster and exports DATAAPI_TEST_PG_URL.
 *   - CI provides a PostgreSQL service container and exports DATAAPI_TEST_PG_URL.
 *   - `npm run test:integration` requires DATAAPI_TEST_PG_URL and fails fast when it is missing.
 *
 * There is no in-process / in-memory substitute: every helper here talks to a
 * real server over the connection in DATAAPI_TEST_PG_URL.
 */

const crypto = require("node:crypto");
const { TEST_PG_URL_ENV, parsePostgresUrl } = require("../../../scripts/lib/postgres-harness");

function hasTestPostgresEnv(env = process.env) {
  return Boolean(env[TEST_PG_URL_ENV]);
}

function requireTestPostgresUrl(env = process.env) {
  if (!hasTestPostgresEnv(env)) {
    throw new Error(
      [
        `${TEST_PG_URL_ENV} is not configured.`,
        "  Real PostgreSQL tests never fall back to an in-memory database.",
        "  Run `npm run test:postgres` to start an embedded real PostgreSQL cluster,",
        "  or export a connection url, e.g. postgresql://user:<password>@127.0.0.1:5432/postgres."
      ].join("\n")
    );
  }
  return env[TEST_PG_URL_ENV];
}

/** Connection parts for the configured test server (password never logged). */
function getTestPostgresConnection(env = process.env) {
  const url = requireTestPostgresUrl(env);
  return { url, ...parsePostgresUrl(url) };
}

/** Pool/client options matching the configured test server. */
function pgClientConfig(connection, overrides = {}) {
  return {
    host: connection.host,
    port: connection.port,
    database: connection.database,
    user: connection.user,
    password: connection.password,
    ...(connection.ssl ? { ssl: true } : {}),
    ...overrides
  };
}

function assertSafeSchemaName(name) {
  if (typeof name !== "string" || !/^[a-z_][a-z0-9_]*$/.test(name)) {
    throw new Error(`Unsafe PostgreSQL identifier: ${JSON.stringify(name)}`);
  }
  return name;
}

function randomSchemaName(prefix = "dataapi_it") {
  return assertSafeSchemaName(`${prefix}_${crypto.randomBytes(6).toString("hex")}`);
}

async function createSchema(executor, name) {
  assertSafeSchemaName(name);
  await executor.query(`CREATE SCHEMA "${name}"`);
  return name;
}

async function dropSchema(executor, name) {
  assertSafeSchemaName(name);
  await executor.query(`DROP SCHEMA IF EXISTS "${name}" CASCADE`);
}

async function schemaExists(executor, name) {
  assertSafeSchemaName(name);
  const result = await executor.query("SELECT 1 FROM information_schema.schemata WHERE schema_name = $1", [name]);
  return result.rowCount > 0;
}

/**
 * Create an isolated random schema and drop it afterwards. Only this schema is
 * touched; no other test or business data is affected.
 *
 * The pool created here is always released, including when schema creation
 * fails. Cleanup failures are surfaced instead of being silently swallowed.
 */
async function withTestSchema(connection, run, options = {}) {
  const { Pool } = require("pg");
  const prefix = options.prefix || "dataapi_it";
  const name = randomSchemaName(prefix);
  const ownPool = options.executor ? null : new Pool(pgClientConfig(connection, options.poolOptions));
  const executor = options.executor || ownPool;

  let created = false;
  let primaryError = null;

  try {
    await createSchema(executor, name);
    created = true;
    return await run({
      schema: name,
      executor,
      qualified: (table) => `"${name}".${table}`
    });
  } catch (error) {
    primaryError = error;
    throw error;
  } finally {
    const cleanupErrors = [];
    if (created) {
      try {
        await dropSchema(executor, name);
      } catch (error) {
        cleanupErrors.push(error);
      }
    }
    if (ownPool) {
      try {
        await ownPool.end();
      } catch (error) {
        cleanupErrors.push(error);
      }
    }
    if (cleanupErrors.length > 0) {
      if (primaryError) {
        // Keep the original failure as the thrown error but record cleanup problems.
        primaryError.cleanupErrors = cleanupErrors;
        console.error(
          `[pg-test] cleanup failed for schema '${name}': ${cleanupErrors.map((error) => error.message).join("; ")}`
        );
      } else {
        throw new Error(`cleanup failed for schema '${name}': ${cleanupErrors.map((error) => error.message).join("; ")}`, {
          cause: cleanupErrors[0]
        });
      }
    }
  }
}

module.exports = {
  TEST_PG_URL_ENV,
  assertSafeSchemaName,
  createSchema,
  dropSchema,
  getTestPostgresConnection,
  hasTestPostgresEnv,
  pgClientConfig,
  randomSchemaName,
  requireTestPostgresUrl,
  schemaExists,
  withTestSchema
};
