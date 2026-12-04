"use strict";

/**
 * review-158: real TLS verification of the frozen store-tools CLI against a
 * private embedded PostgreSQL with TLS enabled.
 *
 * Explicit private entry (NOT part of the default PG enumeration):
 *   node --test tests/store-tools-tls/pg-tls-tools.test.js
 *
 * It never modifies the frozen tools/helper; the public CLI is invoked as an
 * opaque command and the public `runStoreTools` test helper is only read.
 */

process.env.NODE_ENV = "test";
process.env.DATAAPI_SECRET_KEY = process.env.DATAAPI_SECRET_KEY || "dataapi-tls-fixture-test-secret-key";

const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { test, after } = require("node:test");

const { runStoreTools, makeTempDir, cleanupTempDirs: cleanupCliTempDirs } = require("../store-tools/helpers/store-tools");
const {
  boundedEnd,
  certificateFacts,
  cleanupTempDirs,
  createDatabase,
  dropDatabase,
  hasTlsHandshakeEvidence,
  probeTls,
  startTlsCluster,
  unrelatedCaFile,
  urlFor,
  userObjectCount,
  withAdmin
} = require("./helpers/tls-pg");

const ENV = "DATAAPI_TLS_PG_URL";
const cluster = {};
let clusterStop = null;

after(async () => {
  if (clusterStop) {
    await clusterStop().catch((error) => {
      throw new Error(`the private TLS cluster was not stopped/removed: ${error && error.message}`);
    });
  }
  const failures = [...cleanupTempDirs(), ...cleanupCliTempDirs()];
  if (failures.length > 0) throw new Error(`this run could not remove ${failures.length} of its own directories`);
});

async function ensureCluster() {
  if (!clusterStop) {
    const started = await startTlsCluster();
    Object.assign(cluster, started);
    clusterStop = started.stop;
  }
  return cluster;
}

async function seedSource(tlsCluster) {
  return withAdmin(tlsCluster, async (client) => {
    await client.query("CREATE TABLE IF NOT EXISTS tls_items (id integer PRIMARY KEY, label text NOT NULL)");
    await client.query("DELETE FROM tls_items");
    await client.query("INSERT INTO tls_items (id, label) VALUES (1, 'alpha'), (2, 'beta'), (3, 'gamma')");
  });
}

/** The chain-only TLS policy `verify-ca` uses: CA verified, host name not. */
function chainOnlyCa(caFile) {
  return { rejectUnauthorized: true, ca: fs.readFileSync(caFile, "utf8"), checkServerIdentity: () => undefined };
}

/** Reads the restored rows over a real TLS connection. */
async function readRows(tlsCluster, database, ssl) {
  const { Client } = require("pg");
  const client = new Client({
    host: tlsCluster.host,
    port: tlsCluster.port,
    database,
    user: tlsCluster.user,
    password: tlsCluster.password,
    ssl,
    connectionTimeoutMillis: 10000,
    statement_timeout: 10000
  });
  await client.connect();
  let failure = null;
  try {
    const result = await client.query("SELECT id, label FROM tls_items ORDER BY id");
    return result.rows;
  } catch (error) {
    failure = error;
    throw error;
  } finally {
    const closed = await boundedEnd(client, 10000);
    if (!closed) {
      const endError = new Error("the read-back client was not confirmed closed");
      if (failure) failure.endFailure = endError;
      else throw endError;
    }
  }
}

test("the fixture certificate is a server certificate for localhost in its validity window", async () => {
  const facts = certificateFacts();
  assert.match(String(facts.subject), /CN=localhost/);
  assert.match(String(facts.subjectAltName), /DNS:localhost/);
  const now = Date.now();
  assert.ok(Date.parse(facts.validFrom) < now && Date.parse(facts.validTo) > now);
  // Honest boundary: this is the repository's MySQL *server* certificate. It
  // carries serverAuth and no clientAuth, so it is never presented - and never
  // claimed - as a client certificate in this package.
  const eku = facts.extendedKeyUsage;
  assert.equal(Array.isArray(eku), true, "the fixture certificate must declare its extended key usage");
  assert.equal(eku.includes("1.3.6.1.5.5.7.3.1"), true, "the fixture certificate is a server certificate");
  assert.equal(eku.includes("1.3.6.1.5.5.7.3.2"), false, "the fixture certificate must not claim clientAuth");
});

test("sslmode=require really backs up and restores over TLS and the restored rows are readable", async () => {
  const tlsCluster = await ensureCluster();
  await seedSource(tlsCluster);
  const beforeObjects = await userObjectCount(tlsCluster, tlsCluster.database);
  const dir = makeTempDir("require");
  const dumpFile = path.join(dir, "tls.dump");
  const targetDatabase = `dataapi_tls_req_${crypto.randomBytes(3).toString("hex")}`;
  await createDatabase(tlsCluster, targetDatabase);
  try {
    const backup = await runStoreTools(["backup", "--database-env", ENV, "--out", dumpFile, "--json"], {
      env: { [ENV]: urlFor(tlsCluster, { sslmode: "require" }) },
      timeoutMs: 300000
    });
    assert.equal(backup.code, 0, `require backup must succeed: ${backup.stdout}${backup.stderr}`);
    assert.equal(backup.json.toolMode, "cache");

    const restore = await runStoreTools(["restore", "--database-env", ENV, "--in", dumpFile, "--json"], {
      env: { [ENV]: urlFor(tlsCluster, { database: targetDatabase, sslmode: "require" }) },
      timeoutMs: 300000
    });
    assert.equal(restore.code, 0, `require restore must succeed: ${restore.stdout}${restore.stderr}`);

    const rows = await readRows(tlsCluster, targetDatabase, { rejectUnauthorized: false });
    assert.deepEqual(rows.map((row) => row.label), ["alpha", "beta", "gamma"], "the restored content must match");

    const probe = await probeTls(tlsCluster, { ssl: { rejectUnauthorized: false } });
    assert.equal(probe.ssl, true, "the server must report SSL for a TLS connection");
    assert.ok(hasTlsHandshakeEvidence(tlsCluster.serverLog), "the server connection log must show a TLS handshake");
    assert.equal(await userObjectCount(tlsCluster, tlsCluster.database), beforeObjects, "the source is unchanged");
  } finally {
    await dropDatabase(tlsCluster, targetDatabase);
  }
});

test("sslmode=verify-full succeeds for localhost with the fixture CA and fails for an IP address", async () => {
  const tlsCluster = await ensureCluster();
  await seedSource(tlsCluster);
  const dir = makeTempDir("verify-full");

  const localhostDump = path.join(dir, "localhost.dump");
  const localhostBackup = await runStoreTools(["backup", "--database-env", ENV, "--out", localhostDump, "--json"], {
    env: {
      [ENV]: urlFor(tlsCluster, {
        host: "localhost",
        sslmode: "verify-full",
        sslrootcert: tlsCluster.credentials.ca
      })
    },
    timeoutMs: 300000
  });
  assert.equal(
    localhostBackup.code,
    0,
    `verify-full(localhost) must succeed: ${localhostBackup.stdout}${localhostBackup.stderr}`
  );

  const ipDump = path.join(dir, "ip.dump");
  const ipBackup = await runStoreTools(["backup", "--database-env", ENV, "--out", ipDump, "--json"], {
    env: {
      [ENV]: urlFor(tlsCluster, {
        host: tlsCluster.host,
        sslmode: "verify-full",
        sslrootcert: tlsCluster.credentials.ca
      })
    },
    timeoutMs: 300000
  });
  assert.notEqual(ipBackup.code, 0, "verify-full against an IP outside the SAN must fail");
  assert.equal(fs.existsSync(ipDump), false, "a refused backup must leave no artifact");

  // A restore that reuses the valid dump but demands the host name over the IP
  // must be refused before anything is written into the target.
  const targetDatabase = `dataapi_tls_vfull_${crypto.randomBytes(3).toString("hex")}`;
  await createDatabase(tlsCluster, targetDatabase);
  try {
    const restore = await runStoreTools(["restore", "--database-env", ENV, "--in", localhostDump, "--json"], {
      env: {
        [ENV]: urlFor(tlsCluster, {
          database: targetDatabase,
          host: tlsCluster.host,
          sslmode: "verify-full",
          sslrootcert: tlsCluster.credentials.ca
        })
      },
      timeoutMs: 300000
    });
    assert.notEqual(restore.code, 0, "verify-full against an IP outside the SAN must refuse the restore");
    assert.equal(
      await userObjectCount(tlsCluster, targetDatabase),
      0,
      "a refused verify-full restore must not leave a half restore"
    );
  } finally {
    await dropDatabase(tlsCluster, targetDatabase);
  }
});

test("verify-ca really backs up and restores over the IP with the correct CA although the SAN has no IP entry", async () => {
  const tlsCluster = await ensureCluster();
  await seedSource(tlsCluster);
  const dir = makeTempDir("verify-ca");
  const dumpFile = path.join(dir, "ip-verify-ca.dump");

  // libpq's verify-ca checks the chain, not the host name, so the native tool
  // must accept the IP address.
  const backup = await runStoreTools(["backup", "--database-env", ENV, "--out", dumpFile, "--json"], {
    env: {
      [ENV]: urlFor(tlsCluster, {
        host: tlsCluster.host,
        sslmode: "verify-ca",
        sslrootcert: tlsCluster.credentials.ca
      })
    },
    timeoutMs: 300000
  });
  assert.equal(backup.code, 0, `verify-ca(IP) native backup must succeed: ${backup.stdout}${backup.stderr}`);
  assert.ok(fs.statSync(dumpFile).size > 0);

  // The same URL through the restore entry first runs the internal emptiness
  // check, which must verify the CA chain without also demanding a host name
  // match: libpq's verify-ca semantics, not a weaker rejectUnauthorized=false.
  const targetDatabase = `dataapi_tls_vca_${crypto.randomBytes(3).toString("hex")}`;
  await createDatabase(tlsCluster, targetDatabase);
  try {
    const restore = await runStoreTools(["restore", "--database-env", ENV, "--in", dumpFile, "--json"], {
      env: {
        [ENV]: urlFor(tlsCluster, {
          database: targetDatabase,
          host: tlsCluster.host,
          sslmode: "verify-ca",
          sslrootcert: tlsCluster.credentials.ca
        })
      },
      timeoutMs: 300000
    });
    assert.equal(restore.code, 0, `verify-ca(IP) restore must really succeed: ${restore.stdout}${restore.stderr}`);

    // The restored content is read back over the same chain-only TLS policy.
    const rows = await readRows(tlsCluster, targetDatabase, chainOnlyCa(tlsCluster.credentials.ca));
    assert.equal(
      rows.map((row) => row.label).join(","),
      "alpha,beta,gamma",
      "the verify-ca restore must contain the source rows"
    );
    assert.ok(
      (await userObjectCount(tlsCluster, targetDatabase)) > 0,
      "a completed verify-ca restore must have left the real user objects behind"
    );
  } finally {
    await dropDatabase(tlsCluster, targetDatabase);
  }
});

test("an unrelated CA is rejected by verify-full and leaves no artifact or partial restore", async () => {
  const tlsCluster = await ensureCluster();
  await seedSource(tlsCluster);
  const wrongCa = unrelatedCaFile();
  const dir = makeTempDir("wrong-ca");
  const dumpFile = path.join(dir, "wrong-ca.dump");
  const validDump = path.join(dir, "valid.dump");
  const targetDatabase = `dataapi_tls_badca_${crypto.randomBytes(3).toString("hex")}`;
  await createDatabase(tlsCluster, targetDatabase);
  try {
    const beforeObjects = await userObjectCount(tlsCluster, targetDatabase);
    const backup = await runStoreTools(["backup", "--database-env", ENV, "--out", dumpFile, "--json"], {
      env: { [ENV]: urlFor(tlsCluster, { host: "localhost", sslmode: "verify-full", sslrootcert: wrongCa }) },
      timeoutMs: 300000
    });
    assert.notEqual(backup.code, 0, "an unrelated CA must be rejected");
    assert.equal(fs.existsSync(dumpFile), false, "a refused backup must leave no artifact");
    assert.equal(await userObjectCount(tlsCluster, targetDatabase), beforeObjects, "the target is untouched");

    // The same unrelated CA must also refuse the restore of a real dump, and
    // the refusal must not leave a half restore behind.
    const validBackup = await runStoreTools(["backup", "--database-env", ENV, "--out", validDump, "--json"], {
      env: {
        [ENV]: urlFor(tlsCluster, {
          host: "localhost",
          sslmode: "verify-full",
          sslrootcert: tlsCluster.credentials.ca
        })
      },
      timeoutMs: 300000
    });
    assert.equal(validBackup.code, 0, `the control backup must succeed: ${validBackup.stdout}${validBackup.stderr}`);

    const restore = await runStoreTools(["restore", "--database-env", ENV, "--in", validDump, "--json"], {
      env: {
        [ENV]: urlFor(tlsCluster, {
          database: targetDatabase,
          host: "localhost",
          sslmode: "verify-full",
          sslrootcert: wrongCa
        })
      },
      timeoutMs: 300000
    });
    assert.notEqual(restore.code, 0, "an unrelated CA must refuse the restore");
    assert.equal(
      await userObjectCount(tlsCluster, targetDatabase),
      beforeObjects,
      "a refused restore must leave no user object behind"
    );
  } finally {
    await dropDatabase(tlsCluster, targetDatabase);
  }
});
