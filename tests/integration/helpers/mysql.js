"use strict";

/**
 * Reusable real-MySQL helpers for integration tests.
 *
 * The server is provided out of band:
 *   - `node scripts/run-mysql-tests.js` prepares a local server from the
 *     official ZIP and exports DATAAPI_TEST_MYSQL_URL;
 *   - `--strict-env` requires DATAAPI_TEST_MYSQL_URL and never prepares one.
 *
 * There is no in-memory substitute. An externally provided URL is only used,
 * never initialised or cleaned up: the helper creates and drops only its own
 * random test database.
 */

const crypto = require("node:crypto");
const { TEST_MYSQL_URL_ENV, parseMysqlUrl } = require("../../../scripts/lib/mysql-harness");

function hasTestMysqlEnv(env = process.env) {
  return Boolean(env[TEST_MYSQL_URL_ENV]);
}

function requireTestMysqlUrl(env = process.env) {
  if (!hasTestMysqlEnv(env)) {
    throw new Error(
      [
        `${TEST_MYSQL_URL_ENV} is not configured.`,
        "  Real MySQL tests never fall back to an in-memory database.",
        "  Run `node scripts/run-mysql-tests.js` to prepare a local server,",
        "  or export a connection url, e.g. mysql://user:<password>@127.0.0.1:3306/dataapi_test."
      ].join("\n")
    );
  }
  return env[TEST_MYSQL_URL_ENV];
}

/** Connection parts for the configured test server (password never logged). */
function getTestMysqlConnection(env = process.env) {
  const url = requireTestMysqlUrl(env);
  return { url, ...parseMysqlUrl(url) };
}

function mysqlClientConfig(connection, overrides = {}) {
  return {
    host: connection.host,
    port: connection.port,
    user: connection.user,
    password: connection.password,
    ...(connection.ssl ? { ssl: connection.ssl } : {}),
    ...overrides
  };
}

function assertSafeDatabaseName(name) {
  if (typeof name !== "string" || !/^[a-z_][a-z0-9_]{0,63}$/.test(name)) {
    throw new Error(`Unsafe MySQL database identifier: ${JSON.stringify(name)}`);
  }
  return name;
}

function randomDatabaseName(prefix = "dataapi_it") {
  return assertSafeDatabaseName(`${prefix}_${crypto.randomBytes(6).toString("hex")}`);
}

async function withClient(connection, run, options = {}) {
  const mysql = require("mysql2/promise");
  const client = await mysql.createConnection({
    ...mysqlClientConfig(connection),
    connectTimeout: options.connectTimeoutMs || 10000,
    enableKeepAlive: false,
    multipleStatements: false
  });
  try {
    return await run(client);
  } finally {
    try {
      await client.end();
    } catch {
      try {
        client.destroy();
      } catch {
        /* ignore */
      }
    }
  }
}

async function createDatabase(executor, name) {
  assertSafeDatabaseName(name);
  await executor.query(`CREATE DATABASE \`${name}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_ai_ci`);
  return name;
}

async function dropDatabase(executor, name) {
  assertSafeDatabaseName(name);
  await executor.query(`DROP DATABASE IF EXISTS \`${name}\``);
}

async function databaseExists(executor, name) {
  assertSafeDatabaseName(name);
  const [rows] = await executor.query(
    "SELECT 1 FROM information_schema.schemata WHERE schema_name = ?",
    [name]
  );
  return rows.length > 0;
}

/**
 * Creates an isolated random database, runs the callback and drops only that
 * database afterwards. The caller's own connection is always released.
 */
async function withTestDatabase(connection, run, options = {}) {
  const mysql = require("mysql2/promise");
  const name = randomDatabaseName(options.prefix || "dataapi_it");
  const ownsExecutor = !options.executor;
  const executor =
    options.executor ||
    (await mysql.createConnection({
      ...mysqlClientConfig(connection),
      connectTimeout: options.connectTimeoutMs || 10000,
      enableKeepAlive: false,
      multipleStatements: false
    }));

  let created = false;
  let primaryError = null;
  try {
    await createDatabase(executor, name);
    created = true;
    return await run({
      database: name,
      executor,
      qualified: (table) => `\`${name}\`.\`${table}\``
    });
  } catch (error) {
    primaryError = error;
    throw error;
  } finally {
    const cleanupErrors = [];
    if (created) {
      try {
        await dropDatabase(executor, name);
      } catch (error) {
        cleanupErrors.push(error);
      }
    }
    if (ownsExecutor) {
      try {
        await executor.end();
      } catch (error) {
        cleanupErrors.push(error);
      }
    }
    if (cleanupErrors.length > 0) {
      if (primaryError) {
        primaryError.cleanupErrors = cleanupErrors;
        console.error(`[mysql-test] cleanup failed for database '${name}'`);
      } else {
        throw new Error(`cleanup failed for database '${name}': ${cleanupErrors[0].message}`, {
          cause: cleanupErrors[0]
        });
      }
    }
  }
}

module.exports = {
  TEST_MYSQL_URL_ENV,
  assertSafeDatabaseName,
  createDatabase,
  databaseExists,
  dropDatabase,
  getTestMysqlConnection,
  hasTestMysqlEnv,
  mysqlClientConfig,
  randomDatabaseName,
  requireTestMysqlUrl,
  withClient,
  withTestDatabase
};
