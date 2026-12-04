"use strict";

/**
 * Private TLS PostgreSQL fixture for review-158.
 *
 * It starts its own embedded cluster with `ssl=on`, using a COPY of the
 * repository's existing MySQL TLS certificates (the originals are only read).
 * Nothing here touches production code, the public PG harness, or the frozen
 * store-tools files; the public CLI is only invoked as an opaque command.
 */

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const crypto = require("node:crypto");
const { startEmbeddedPostgres } = require("../../../scripts/lib/postgres-harness");

const ROOT = path.resolve(__dirname, "..", "..", "..");
const CERT_DIR = path.join(ROOT, "tests", "fixtures", "mysql", "tls");
const CA_FILE = path.join(CERT_DIR, "ca.pem");
const SERVER_CERT = path.join(CERT_DIR, "server-cert.pem");
const SERVER_KEY = path.join(CERT_DIR, "server-key.pem");

const tempDirs = [];

function makeTempDir(label) {
  const dir = path.resolve(fs.mkdtempSync(path.join(os.tmpdir(), `dataapi-tls-${label}-`)));
  tempDirs.push(dir);
  return dir;
}

function cleanupTempDirs() {
  const failures = [];
  for (const dir of tempDirs.splice(0)) {
    try {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    } catch (error) {
      failures.push({ dir, error });
      console.error(`[store-tools-tls] could not remove its own temporary directory: ${error && error.message}`);
    }
  }
  return failures;
}

/** Copies the server certificate/key into a private directory (0600 key). */
function copyServerCredentials() {
  const dir = makeTempDir("certs");
  const cert = path.join(dir, "server-cert.pem");
  const key = path.join(dir, "server-key.pem");
  const ca = path.join(dir, "ca.pem");
  fs.copyFileSync(SERVER_CERT, cert);
  fs.copyFileSync(SERVER_KEY, key);
  fs.copyFileSync(CA_FILE, ca);
  if (process.platform !== "win32") {
    fs.chmodSync(key, 0o600);
    fs.chmodSync(cert, 0o644);
    fs.chmodSync(ca, 0o644);
  }
  return { dir, cert, key, ca, keyMode: fs.statSync(key).mode & 0o777 };
}

/** A public root certificate that has nothing to do with this fixture. */
function unrelatedCaFile() {
  const { rootCertificates } = require("node:tls");
  const dir = makeTempDir("wrong-ca");
  const file = path.join(dir, "unrelated-ca.pem");
  fs.writeFileSync(file, `${rootCertificates[0]}\n`);
  return file;
}

function certificateFacts(file = SERVER_CERT) {
  const { X509Certificate } = require("node:crypto");
  const cert = new X509Certificate(fs.readFileSync(file));
  // Node exposes the extended-key-usage OIDs through `keyUsage`, as a plain
  // array in current releases and as a method in older ones.
  const rawKeyUsage = cert.keyUsage;
  const extendedKeyUsage =
    typeof rawKeyUsage === "function"
      ? rawKeyUsage.call(cert)
      : typeof rawKeyUsage === "object" && rawKeyUsage !== null
        ? rawKeyUsage
        : undefined;
  return {
    subject: cert.subject,
    subjectAltName: cert.subjectAltName,
    validFrom: cert.validFrom,
    validTo: cert.validTo,
    extendedKeyUsage: extendedKeyUsage === undefined ? null : extendedKeyUsage
  };
}

/** Real TLS cluster with the fixture certificate; the log captures handshakes. */
async function startTlsCluster({ logConnections = true } = {}) {
  const credentials = copyServerCredentials();
  const flags = [
    "-c",
    "ssl=on",
    "-c",
    `ssl_cert_file=${credentials.cert}`,
    "-c",
    `ssl_key_file=${credentials.key}`
  ];
  if (logConnections) flags.push("-c", "log_connections=on");
  const instance = await startEmbeddedPostgres({ postgresFlags: flags });
  // The shared harness owns the server log and does not forward a caller's
  // `onLog`, so the TLS evidence is read from the log it really keeps (the
  // server's own `SSL enabled (...)` line lands there).
  const serverLog = Array.isArray(instance.logLines) ? instance.logLines : [];
  // The harness exports only the connection URL; the real user/info have to be
  // read out of it (there is no separate `password` field to rely on).
  const parsed = new URL(instance.url);
  const user = decodeURIComponent(parsed.username);
  const password = decodeURIComponent(parsed.password);
  const database = decodeURIComponent(parsed.pathname.replace(/^\//, ""));
  if (!user || !password || !database) {
    await instance.stop().catch(() => {});
    throw new Error("the private TLS fixture could not read its credentials out of the harness URL");
  }
  return {
    instance,
    credentials,
    serverLog,
    url: instance.url,
    host: instance.host,
    port: instance.port,
    user,
    password,
    database,
    stop: instance.stop
  };
}

function hasTlsHandshakeEvidence(serverLog) {
  return serverLog.some((line) => /SSL enabled|TLSv1|cipher=/i.test(line));
}

/** Builds a URL for this fixture with an explicit TLS policy. */
function urlFor(cluster, { host = cluster.host, database = cluster.database, sslmode, sslrootcert } = {}) {
  const auth = `${encodeURIComponent(cluster.user)}:${encodeURIComponent(cluster.password)}`;
  const base = `postgresql://${auth}@${host}:${cluster.port}/${encodeURIComponent(database)}`;
  const params = [];
  if (sslmode) params.push(`sslmode=${encodeURIComponent(sslmode)}`);
  if (sslrootcert) params.push(`sslrootcert=${encodeURIComponent(sslrootcert)}`);
  return params.length > 0 ? `${base}?${params.join("&")}` : base;
}

/** Bounded admin client for this fixture; its end is always reported. */
async function withAdmin(cluster, run) {
  const { Client } = require("pg");
  const client = new Client({
    host: cluster.host,
    port: cluster.port,
    database: cluster.database,
    user: cluster.user,
    password: cluster.password,
    connectionTimeoutMillis: 10000,
    statement_timeout: 30000
  });
  await client.connect();
  let failure = null;
  try {
    return await run(client);
  } catch (error) {
    failure = error;
    throw error;
  } finally {
    const closed = await boundedEnd(client, 10000);
    if (!closed) {
      const endError = new Error("the fixture admin client was not confirmed closed");
      if (failure) failure.endFailure = endError;
      else throw endError;
    }
  }
}

async function boundedEnd(client, timeoutMs) {
  if (!client || typeof client.end !== "function") return false;
  let timer = null;
  try {
    return await Promise.race([
      Promise.resolve()
        .then(() => client.end())
        .then(
          () => true,
          () => false
        ),
      new Promise((resolve) => {
        timer = setTimeout(() => resolve(false), timeoutMs);
      })
    ]);
  } finally {
    clearTimeout(timer);
  }
}

async function createDatabase(cluster, name) {
  return withAdmin(cluster, async (client) => {
    await client.query(`CREATE DATABASE "${name}"`);
    return name;
  });
}

async function dropDatabase(cluster, name) {
  if (!name) return;
  return withAdmin(cluster, async (client) => {
    await client.query(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
  });
}

/**
 * Every user object the emptiness check itself counts: relations (including
 * sequences), functions, enum types, extensions and non-default schemas. A
 * failed restore that leaves any of these behind is a half-restore, so the
 * before/after protection must not look at tables alone.
 */
const USER_OBJECTS_SQL = `SELECT (
    (SELECT count(*)::int FROM pg_class c
       JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname NOT IN ('pg_catalog','information_schema','pg_toast')
        AND c.relkind IN ('r','p','v','m','S','f'))
  + (SELECT count(*)::int FROM pg_proc p
       JOIN pg_namespace n ON n.oid = p.pronamespace
      WHERE n.nspname NOT IN ('pg_catalog','information_schema'))
  + (SELECT count(*)::int FROM pg_type t
       JOIN pg_namespace n ON n.oid = t.typnamespace
      WHERE n.nspname NOT IN ('pg_catalog','information_schema') AND t.typtype = 'e')
  + (SELECT count(*)::int FROM pg_extension WHERE extname <> 'plpgsql')
  + (SELECT count(*)::int FROM pg_namespace
      WHERE nspname NOT IN ('pg_catalog','information_schema','public','pg_toast'))
) AS total`;

async function userObjectCount(cluster, database) {
  const { Client } = require("pg");
  const client = new Client({
    host: cluster.host,
    port: cluster.port,
    database,
    user: cluster.user,
    password: cluster.password,
    connectionTimeoutMillis: 10000,
    statement_timeout: 30000
  });
  await client.connect();
  let failure = null;
  try {
    const result = await client.query(USER_OBJECTS_SQL);
    return result.rows[0].total;
  } catch (error) {
    failure = error;
    throw error;
  } finally {
    const closed = await boundedEnd(client, 10000);
    if (!closed) {
      const endError = new Error("the fixture verification client was not confirmed closed");
      if (failure) failure.endFailure = endError;
      else throw endError;
    }
  }
}

/** Independent TLS probe: proves the server really speaks TLS to this client. */
async function probeTls(cluster, { ssl }) {
  const { Client } = require("pg");
  const client = new Client({
    host: cluster.host,
    port: cluster.port,
    database: cluster.database,
    user: cluster.user,
    password: cluster.password,
    ssl,
    connectionTimeoutMillis: 10000,
    statement_timeout: 10000
  });
  await client.connect();
  let failure = null;
  try {
    const result = await client.query("SELECT ssl, version FROM pg_stat_ssl WHERE pid = pg_backend_pid()");
    return { ssl: Boolean(result.rows[0] && result.rows[0].ssl), version: result.rows[0] && result.rows[0].version };
  } catch (error) {
    failure = error;
    throw error;
  } finally {
    const closed = await boundedEnd(client, 10000);
    if (!closed) {
      const endError = new Error("the TLS probe client was not confirmed closed");
      if (failure) failure.endFailure = endError;
      else throw endError;
    }
  }
}

module.exports = {
  CA_FILE,
  SERVER_CERT,
  SERVER_KEY,
  boundedEnd,
  certificateFacts,
  cleanupTempDirs,
  copyServerCredentials,
  createDatabase,
  dropDatabase,
  hasTlsHandshakeEvidence,
  makeTempDir,
  probeTls,
  startTlsCluster,
  unrelatedCaFile,
  urlFor,
  userObjectCount,
  withAdmin
};
