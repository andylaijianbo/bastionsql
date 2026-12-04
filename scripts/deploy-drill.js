#!/usr/bin/env node
"use strict";
// Local, container-free deployment drill (roadmap G5 section 4, R207-10).
//
// It exercises the real artefacts a second operator uses, in a clean temporary
// directory: write a config, start the server through the CLI, wait for the
// readiness probe, make an authenticated management call, register a real data
// source, publish and activate a release through the management API, invoke that
// release through the serving surface, stop the server, take a file-level
// backup, restart on the same database, migrate a released v1 database forward,
// prove the documented "database newer than the code" refusal, restore the
// backup into a fresh directory and invoke the restored release again.
//
// Two things make the drill's claims real rather than structural:
//
//   * The invocation is a real query against a real PostgreSQL. The data source
//     is the cluster this drill starts itself from the `embedded-postgres`
//     devDependency (the same binaries `npm run test:postgres` uses), on a free
//     loopback port and a temporary data directory. Nothing is mocked and no
//     external service is required.
//   * The v1 database under "upgrade" is the released v1 shape with real
//     business rows in it. No older build of this project is available, so the
//     drill produces that shape itself by removing the tables the single later
//     migration creates and stamping the recorded version back to 1. What that
//     proves is the forward migration of a v1 file (its tables are exactly the
//     released v1 set, its rows are real) — see the comment on `downgradeToV1`
//     for what it does not prove.
//
// The container image itself is still built only where a container engine
// exists; this drill never needs one.
const { spawn } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { DatabaseSync } = require("node:sqlite");
const ROOT = path.resolve(__dirname, "..");
const CLI = path.join(ROOT, "src", "cli", "bin.js");
const SECRET_KEY = "drill-secret-key-strictly-32-bytes-ok";
const PARAM_KEY = "drill-param-hash-key-strictly-32-bytes";
const PG_HARNESS = require("./lib/postgres-harness");
// The released SQLite schema version this build upgrades from and to.
const SQLITE_V1 = 1;
const SQLITE_CURRENT = 2;
// The tables the second (and last) SQLite migration creates. They are the whole
// difference between a released v1 file and the current shape, which is what
// makes a faithful v1 file reproducible without an older build.
const MIGRATION_2_TABLES = ["sessions", "one_time_records", "notifications", "store_meta"];
// A version no build of this project has ever written: used to prove the
// documented refusal instead of describing it.
const FUTURE_SCHEMA_VERSION = 99;
function now() {
  return Date.now();
}
function freePort() {
  return new Promise((resolve, reject) => {
    const net = require("node:net");
    const probe = net.createServer();
    probe.on("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const { port } = probe.address();
      probe.close(() => resolve(port));
    });
  });
}

function writeConfig(dir, dbPath, port) {
  const configPath = path.join(dir, "studio-server.yaml");
  const yaml = [
    "environment: prod",
    "listen:",
    "  host: 127.0.0.1",
    "  port: " + port,
    "  allowInsecureHttp: true",
    "store:",
    "  type: sqlite",
    "  path: " + dbPath.replace(/\\/g, "/"),
    "secrets:",
    "  secretKeyEnv: DATAAPI_SECRET_KEY",
    "  paramHashKeyEnv: DATAAPI_PARAM_HASH_KEY",
    "retention:",
    "  invocationsDays: 0",
    "  auditEventsDays: 0",
    'allowedHosts: ["127.0.0.1", "localhost"]',
    ""
  ].join("\n");
  fs.writeFileSync(configPath, yaml, "utf8");
  return configPath;
}

/** Start the server and resolve once it reports the real listening URL. */
function startServer(configPath, logPath) {
  return new Promise((resolve, reject) => {
    const log = fs.createWriteStream(logPath, { flags: "a" });
    const child = spawn(process.execPath, [CLI, "server", "start", "--config", configPath], {
      cwd: ROOT,
      env: {
        ...process.env,
        DATAAPI_SECRET_KEY: SECRET_KEY,
        DATAAPI_PARAM_HASH_KEY: PARAM_KEY,
        DATAAPI_BOOTSTRAP_ADMIN: "drill-admin"
      },
      windowsHide: true
    });
    let buffer = "";
    let settled = false;
    const onData = (chunk) => {
      const text = chunk.toString("utf8");
      log.write(text);
      buffer += text;
      const bootstrap = buffer.match(/\[Bootstrap\] Author Token: (\S+)/);
      const listening = buffer.match(/Studio Server listening on (http:\/\/\S+)/);
      if (!settled && listening) {
        settled = true;
        resolve({ child, url: listening[1].trim(), bootstrapToken: bootstrap ? bootstrap[1] : null });
      }
    };
    child.stdout.on("data", onData);
    child.stderr.on("data", onData);
    child.on("error", reject);
    child.on("exit", (code) => {
      if (!settled) reject(new Error("server exited before listening (code " + code + "); see " + logPath));
    });
    setTimeout(() => {
      if (!settled) reject(new Error("server did not report listening within 30s; see " + logPath));
    }, 30000).unref();
  });
}

/**
 * Start the server on a database it must refuse, and return the refusal.
 *
 * The documented application-rollback limit (deployment manual section 5) is
 * that older code never runs against a newer schema; a drill that only reads
 * that sentence proves nothing, so this actually starts the server and requires
 * it to exit with that reason instead of listening.
 */
function startServerExpectingRefusal(configPath, logPath) {
  return new Promise((resolve, reject) => {
    const log = fs.createWriteStream(logPath, { flags: "a" });
    const child = spawn(process.execPath, [CLI, "server", "start", "--config", configPath], {
      cwd: ROOT,
      env: { ...process.env, DATAAPI_SECRET_KEY: SECRET_KEY, DATAAPI_PARAM_HASH_KEY: PARAM_KEY },
      windowsHide: true
    });
    let buffer = "";
    let settled = false;
    const settle = (value) => {
      if (!settled) {
        settled = true;
        resolve(value);
      }
    };
    const onData = (chunk) => {
      const text = chunk.toString("utf8");
      log.write(text);
      buffer += text;
      if (/Studio Server listening on/.test(buffer)) {
        settle(null);
      }
    };
    child.stdout.on("data", onData);
    child.stderr.on("data", onData);
    child.on("error", reject);
    child.on("exit", (code) => settle({ code, log: buffer }));
    setTimeout(() => {
      if (!settled) {
        child.kill("SIGKILL");
        settle(null);
      }
    }, 30000).unref();
  });
}

function stopServer(child) {
  return new Promise((resolve) => {
    if (child.exitCode !== null) {
      resolve(child.exitCode);
      return;
    }
    child.once("exit", (code) => resolve(code));
    child.kill("SIGTERM");
    setTimeout(() => {
      if (child.exitCode === null) child.kill("SIGKILL");
    }, 10000).unref();
  });
}

/** One management call. `body` is JSON-encoded when present. */
async function manage(url, token, method, managePath, body) {
  const response = await fetch(url + managePath, {
    method,
    headers: {
      Authorization: "Bearer " + token,
      ...(body === undefined ? {} : { "Content-Type": "application/json" })
    },
    body: body === undefined ? undefined : JSON.stringify(body)
  });
  const text = await response.text();
  let parsed = null;
  try {
    parsed = text ? JSON.parse(text) : null;
  } catch {
    parsed = text;
  }
  return { status: response.status, body: parsed };
}

/** A step's own precondition: an unexpected status is a drill failure. */
function must(what, response, status) {
  if (response.status !== status) {
    throw new Error(what + " returned " + response.status + " (expected " + status + "): " + JSON.stringify(response.body).slice(0, 500));
  }
  return response.body;
}

/** Consume a published release through the real serving surface. */
async function invokeServing(url, credential, servingPath) {
  const response = await fetch(url + servingPath, { headers: { Authorization: "Bearer " + credential } });
  const text = await response.text();
  let parsed = null;
  try {
    parsed = text ? JSON.parse(text) : null;
  } catch {
    parsed = text;
  }
  return { status: response.status, body: parsed };
}

/**
 * The SQLite schema version recorded in a file, read without a store.
 *
 * Reading `user_version` directly is what the drill needs after a migration:
 * the point of the upgrade step is that the *file* moved forward, not that the
 * running server is willing to describe itself.
 */
function recordedSchemaVersion(dbPath) {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const row = db.prepare("PRAGMA user_version").get();
    return row ? Number(Object.values(row)[0]) : 0;
  } finally {
    db.close();
  }
}

/**
 * Turn a current-shape database into the released v1 shape, keeping its rows.
 *
 * The tables this removes are exactly the ones the single later migration
 * creates (`CREATE TABLE IF NOT EXISTS`, purely additive), so the result is the
 * v1 file an older build would have left behind, with this drill's real rows in
 * it. What this proves: the current build migrates a v1 file forward, keeping
 * its data, and keeps serving it. What it does NOT prove: that any particular
 * older build wrote exactly this file — no older build is available here, and a
 * downgrade performed by the drill is not the same evidence as an upgrade of a
 * file an older build produced. The migration statements themselves are the
 * released ones either way.
 */
function downgradeToV1(dbPath) {
  const db = new DatabaseSync(dbPath);
  try {
    db.exec("PRAGMA foreign_keys = OFF;");
    for (const table of MIGRATION_2_TABLES) db.exec(`DROP TABLE IF EXISTS ${table};`);
    db.exec(`PRAGMA user_version = ${SQLITE_V1};`);
  } finally {
    db.close();
  }
}

/** Copy a database file with its WAL sidecars, so the set is consistent. */
function copyDatabase(from, to) {
  fs.copyFileSync(from, to);
  let sidecarBytes = 0;
  for (const suffix of ["-wal", "-shm"]) {
    if (fs.existsSync(from + suffix)) {
      fs.copyFileSync(from + suffix, to + suffix);
      sidecarBytes += fs.statSync(from + suffix).size;
    }
  }
  return sidecarBytes;
}

const DRILL_ROW_VALUE = "drill-row-one";
const API_ID = "drill-items";
const DATASOURCE_ID = "drill-pg";
const CONSUMER_ID = "drill-app";

async function seedDrillTable(pgInfo) {
  const { Client } = require("pg");
  const client = new Client({ connectionString: pgInfo.url, connectionTimeoutMillis: 10000 });
  await client.connect();
  try {
    await client.query("CREATE TABLE drill_items (id INTEGER PRIMARY KEY, name TEXT NOT NULL)");
    await client.query("INSERT INTO drill_items (id, name) VALUES (1, $1)", [DRILL_ROW_VALUE]);
  } finally {
    await client.end();
  }
}

/** The published definition: one path parameter, one real row. */
function drillDefinition() {
  return {
    api: {
      name: "Drill items",
      description: "Reads one row from the drill data source (deployment drill).",
      operation: "SELECT",
      method: "GET",
      path: "/drill-items/{item_id}",
      dataSource: DATASOURCE_ID,
      environment: "prod",
      limits: { timeoutMs: 5000, maxRows: 50 }
    },
    sql: "SELECT id, name FROM drill_items WHERE id = :item_id",
    params: [{ name: "item_id", type: "INTEGER", required: true, source: "path" }],
    fields: [
      { name: "id", type: "INTEGER", permission: "Allowed" },
      { name: "name", type: "TEXT", permission: "Allowed" }
    ]
  };
}

/**
 * Publish and activate a release through the management API, then consume it.
 *
 * Two identities are required and both are real accounts: publication refuses a
 * candidate approved by its own proposer (ADR-0019), so the drill creates a
 * service account to propose and lets the bootstrap administrator review.
 */
async function publishAndActivate(url, adminToken, pgInfo) {
  const connection = new URL(pgInfo.url);
  must(
    "register the data source",
    await manage(url, adminToken, "POST", "/manage/datasources", {
      id: DATASOURCE_ID,
      name: "Drill PostgreSQL",
      dialect: "postgresql",
      environment: "prod",
      connection: {
        host: connection.hostname,
        port: Number(connection.port),
        database: connection.pathname.replace(/^\//, ""),
        user: decodeURIComponent(connection.username),
        password: decodeURIComponent(connection.password)
      }
    }),
    201
  );

  must(
    "create the proposing service account",
    await manage(url, adminToken, "POST", "/manage/accounts", {
      id: "drill-proposer",
      name: "Drill proposer",
      kind: "service",
      roles: ["developer-owner"],
      team: "drill-team"
    }),
    200
  );
  const proposerToken = must(
    "issue the proposer token",
    await manage(url, adminToken, "POST", "/manage/tokens", { accountId: "drill-proposer", name: "drill propose" }),
    200
  ).rawToken;
  if (typeof proposerToken !== "string" || !proposerToken.startsWith("dpat_")) {
    throw new Error("the proposer token was not returned in the documented form");
  }

  const proposed = must(
    "propose the candidate",
    await manage(url, proposerToken, "POST", `/manage/apis/${API_ID}/candidates`, { definition: drillDefinition() }),
    200
  );
  const candidateId = proposed && proposed.candidate ? proposed.candidate.id : null;
  if (!candidateId) throw new Error("propose did not return a candidate id");

  must(
    "approve the candidate",
    await manage(url, adminToken, "POST", `/manage/candidates/${candidateId}/approve`, { comment: "drill approval" }),
    200
  );
  const activated = must(
    "activate the candidate",
    await manage(url, adminToken, "POST", `/manage/candidates/${candidateId}/activate`, { environment: "prod" }),
    200
  );

  must(
    "create the consumer",
    await manage(url, adminToken, "POST", "/manage/consumers", {
      id: CONSUMER_ID,
      name: "Drill app",
      kind: "system",
      team: "drill-team"
    }),
    200
  );
  const credential = must(
    "issue the consumer credential",
    await manage(url, adminToken, "POST", `/manage/consumers/${CONSUMER_ID}/credentials`, { name: "drill" }),
    200
  ).rawSecret;
  if (typeof credential !== "string" || !credential.startsWith("dapi_")) {
    throw new Error("the consumer credential was not returned in the documented form");
  }
  must(
    "create the binding",
    await manage(url, adminToken, "POST", "/manage/bindings", {
      consumerId: CONSUMER_ID,
      apiId: API_ID,
      environment: "prod",
      allowedFields: ["id", "name"]
    }),
    200
  );
  return { candidateId, releaseNo: activated ? activated.releaseNo : null, credential };
}

/** Assert that a serving call returned the real row, not merely a 200. */
function assertServedRow(label, served) {
  if (served.status !== 200) {
    throw new Error(`${label} returned ${served.status}: ${JSON.stringify(served.body).slice(0, 300)}`);
  }
  if (!JSON.stringify(served.body).includes(DRILL_ROW_VALUE)) {
    throw new Error(`${label} answered without the published row: ${JSON.stringify(served.body).slice(0, 300)}`);
  }
  return served.body;
}

async function main() {
  const startedAt = now();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dataapi-drill-"));
  const original = path.join(dir, "original");
  const restored = path.join(dir, "restored");
  const scratch = path.join(dir, "scratch");
  fs.mkdirSync(original);
  fs.mkdirSync(restored);
  fs.mkdirSync(scratch);
  const summary = { dir, steps: [], ok: false };
  // Every server and cluster this drill starts is tracked so a failure cannot
  // leave one running (which would also keep this process alive).
  const running = [];
  let pg = null;
  const step = (name, detail) => {
    summary.steps.push({ name, ...detail });
    process.stdout.write(
      "[drill] " + name + (detail.ms !== undefined ? " " + detail.ms + "ms" : "") + (detail.note ? " - " + detail.note : "") + "\n"
    );
  };
  try {
    // 0. A real PostgreSQL for a real invocation: no container, no external
    // service, the same binaries the PostgreSQL suite uses.
    const pgStartedAt = now();
    pg = await PG_HARNESS.startEmbeddedPostgres({});
    await seedDrillTable(pg);
    step("postgres", { ms: now() - pgStartedAt, note: `${pg.versionNumber} on ${pg.host}:${pg.port}` });

    // 1. Clean start: config, migrations, bootstrap, readiness, real auth call.
    const dbPath = path.join(original, "dataapi.sqlite");
    const configPath = writeConfig(original, dbPath, await freePort());
    const first = await startServer(configPath, path.join(dir, "server-first.log"));
    running.push(first.child);
    step("start", { ms: now() - startedAt, note: first.url });
    const token = first.bootstrapToken;
    if (!token) throw new Error("the first start did not bootstrap an administrator token");
    const ready = await fetch(first.url + "/readyz");
    if (ready.status !== 200) throw new Error("/readyz returned " + ready.status);
    step("ready", { ms: now() - startedAt });
    const health = await fetch(first.url + "/healthz");
    if (health.status !== 200) throw new Error("/healthz returned " + health.status);
    const manageCall = await fetch(first.url + "/manage/accounts", { headers: { Authorization: "Bearer " + token } });
    if (manageCall.status !== 200) throw new Error("authenticated management call returned " + manageCall.status);
    const accounts = await manageCall.json();
    step("manage", { note: accounts.length + " account(s)" });

    // 2. Publish a release and consume it, over the real management API.
    const publishedAt = now();
    const published = await publishAndActivate(first.url, token, pg);
    step("publish", { ms: now() - publishedAt, note: `candidate ${published.candidateId}, release ${published.releaseNo}` });

    const invokeAt = now();
    const served = assertServedRow(
      "the serving call",
      await invokeServing(first.url, published.credential, `/svc/${API_ID}/1`)
    );
    // The explicit-environment form is the same release reached another way, so
    // the invocation is not passing only because the legacy prefix is lenient.
    assertServedRow(
      "the explicit-environment serving call",
      await invokeServing(first.url, published.credential, `/svc/prod/${API_ID}/1`)
    );
    step("invoke", { ms: now() - invokeAt, note: `200 with the published row (${JSON.stringify(served).slice(0, 80)}...)` });

    // The state every later step must preserve. It is read after publishing, not
    // before, so a restart that silently dropped the release's own identities
    // would be caught rather than compared against the bootstrap-only set.
    const durableAccounts = must("account list after publishing", await manage(first.url, token, "GET", "/manage/accounts"), 200);
    summary.accounts = durableAccounts.length;

    // 3. Graceful stop, then a real file-level backup of the stopped database.
    const stopMs = now();
    const code = await stopServer(first.child);
    running.pop();
    const firstLog = fs.readFileSync(path.join(dir, "server-first.log"), "utf8");
    // On POSIX the server's own bounded-shutdown message must appear. Windows
    // has no SIGTERM delivery, so the parent terminates the process instead;
    // that is recorded and the database integrity is then proven by the restart
    // below instead of being assumed.
    const cleanShutdown = code === 0 || /Shut down cleanly on SIGTERM/.test(firstLog);
    if (!cleanShutdown) {
      summary.stopMode = "terminated-by-parent (no POSIX signal delivery on this platform)";
    }
    step("stop", { ms: now() - stopMs, note: cleanShutdown ? "clean shutdown" : summary.stopMode });
    const backupPath = path.join(dir, "backup.sqlite");
    const backupMs = now();
    // SQLite runs in WAL mode: committed transactions can still live in the
    // -wal file, so a file-level backup must take the sidecar files too (the
    // writer is stopped here, so the set is consistent).
    const walBytes = copyDatabase(dbPath, backupPath);
    step("backup", {
      ms: now() - backupMs,
      note: fs.statSync(backupPath).size + " bytes + " + walBytes + " bytes of WAL"
    });

    // 4. Restart on the same database at the same schema version.
    const restartMs = now();
    const second = await startServer(configPath, path.join(dir, "server-restart.log"));
    running.push(second.child);
    const afterRestart = await manage(second.url, token, "GET", "/manage/accounts");
    must("management call after restart", afterRestart, 200);
    if (afterRestart.body.length !== durableAccounts.length) throw new Error("the account set changed across a restart");
    await stopServer(second.child);
    running.pop();
    step("restart", { ms: now() - restartMs, note: afterRestart.body.length + " account(s) preserved" });

    // 5. The real upgrade: migrate a released v1 file forward and keep serving.
    const upgradeMs = now();
    downgradeToV1(dbPath);
    const downgradedTo = recordedSchemaVersion(dbPath);
    if (downgradedTo !== SQLITE_V1) throw new Error(`the v1 database records version ${downgradedTo}`);
    const third = await startServer(configPath, path.join(dir, "server-upgrade.log"));
    running.push(third.child);
    const afterUpgrade = await manage(third.url, token, "GET", "/manage/accounts");
    must("management call after the v1 upgrade", afterUpgrade, 200);
    if (afterUpgrade.body.length !== durableAccounts.length) {
      throw new Error("the account set did not survive the v1 upgrade");
    }
    assertServedRow("the serving call after the v1 upgrade", await invokeServing(third.url, published.credential, `/svc/${API_ID}/1`));
    await stopServer(third.child);
    running.pop();
    const upgradedTo = recordedSchemaVersion(dbPath);
    if (upgradedTo !== SQLITE_CURRENT) throw new Error(`the upgraded database records version ${upgradedTo}`);
    step("upgrade-v1", {
      ms: now() - upgradeMs,
      note: `v${SQLITE_V1} -> v${SQLITE_CURRENT}, ${afterUpgrade.body.length} account(s) and the release preserved, still serving`
    });

    // 6. The documented application-rollback limit, exercised rather than read.
    const refusalMs = now();
    const futureDb = path.join(scratch, "future.sqlite");
    copyDatabase(dbPath, futureDb);
    const stamped = new DatabaseSync(futureDb);
    try {
      stamped.exec(`PRAGMA user_version = ${FUTURE_SCHEMA_VERSION};`);
    } finally {
      stamped.close();
    }
    const refusal = await startServerExpectingRefusal(
      writeConfig(scratch, futureDb, await freePort()),
      path.join(dir, "server-future.log")
    );
    if (refusal === null) throw new Error("the server started on a database newer than the code");
    if (!/higher than supported code version/.test(refusal.log)) {
      throw new Error("the refusal did not carry the documented reason; log: " + refusal.log.slice(-400));
    }
    step("future-schema-refusal", {
      ms: now() - refusalMs,
      note: `v${FUTURE_SCHEMA_VERSION} refused to start (exit ${refusal.code}) with the documented reason`
    });

    // 7. Restore the backup into a fresh directory and verify data + audit chain.
    const restoreMs = now();
    const restoreDb = path.join(restored, "dataapi.sqlite");
    copyDatabase(backupPath, restoreDb);
    const restoreConfig = writeConfig(restored, restoreDb, await freePort());
    const fourth = await startServer(restoreConfig, path.join(dir, "server-restore.log"));
    running.push(fourth.child);
    const afterRestore = await manage(fourth.url, token, "GET", "/manage/accounts");
    must("management call after restore", afterRestore, 200);
    if (afterRestore.body.length !== durableAccounts.length) throw new Error("the restored database does not contain the same accounts");
    const verify = await fetch(fourth.url + "/manage/audit/verify?limit=1000", { headers: { Authorization: "Bearer " + token } });
    const verifyBody = await verify.json();
    if (verifyBody.valid !== true) throw new Error("audit chain does not verify after restore: " + verifyBody.reason);

    // 8. Consume the restored release: a restored database that cannot serve is
    // not a restore, so this is the restore's real acceptance check.
    const restoredServed = assertServedRow(
      "the serving call after restore",
      await invokeServing(fourth.url, published.credential, `/svc/${API_ID}/1`)
    );
    await stopServer(fourth.child);
    running.pop();
    step("restore", {
      ms: now() - restoreMs,
      note: `${afterRestore.body.length} account(s), audit chain verified, release still serving (${JSON.stringify(restoredServed).slice(0, 60)}...)`
    });
    summary.ok = true;
  } catch (error) {
    summary.error = error && error.message ? error.message : String(error);
    process.stderr.write("[drill] FAILED: " + summary.error + "\n");
    process.exitCode = 1;
  } finally {
    // Defensive: stop anything a failed step left running before reporting.
    while (running.length > 0) {
      const child = running.pop();
      try {
        await stopServer(child);
      } catch {
        // The child is already gone.
      }
    }
    if (pg) {
      try {
        // The harness refuses to delete the data directory until every process
        // it started has exited; an unconfirmed stop is reported, never hidden.
        await pg.stop();
      } catch (error) {
        summary.postgresStopError = error && error.message ? error.message : String(error);
        process.stderr.write("[drill] the drill PostgreSQL did not stop cleanly: " + summary.postgresStopError + "\n");
        process.exitCode = 1;
      }
    }
    summary.totalMs = now() - startedAt;
    fs.writeFileSync(path.join(dir, "summary.json"), JSON.stringify(summary, null, 2), "utf8");
    process.stdout.write("[drill] " + (summary.ok ? "complete" : "failed") + " in " + summary.totalMs + "ms; artefacts in " + dir + "\n");
  }
}

if (require.main === module) {
  main();
}

module.exports = {
  DRILL_ROW_VALUE,
  MIGRATION_2_TABLES,
  copyDatabase,
  downgradeToV1,
  drillDefinition,
  freePort,
  recordedSchemaVersion,
  startServer,
  startServerExpectingRefusal,
  stopServer,
  writeConfig
};
