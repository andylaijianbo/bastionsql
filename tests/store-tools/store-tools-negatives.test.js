"use strict";

/**
 * review-137 targeted negatives for the store tools.
 *
 * These belong to the PostgreSQL runner (no `mysql-` prefix): the closed-loop
 * negatives need a real server to prove that a refused migration never creates
 * a target table. Run them explicitly:
 *
 *   npm run test:postgres -- tests/store-tools/store-tools-negatives.test.js
 */

process.env.NODE_ENV = "test";
process.env.DATAAPI_SECRET_KEY = process.env.DATAAPI_SECRET_KEY || "dataapi-store-tools-test-secret-key";

const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { test, after } = require("node:test");
const { DatabaseSync } = require("node:sqlite");

const { createPostgresStore } = require("../../src/server/store/postgres");
const { defaultCacheDir, TOOL_RELEASE } = require("../../scripts/lib/pg-backup-tools");
const { buildConnectionUrl } = require("../../scripts/lib/postgres-harness");
const {
  getTestPostgresConnection,
  pgClientConfig,
  withTestSchema
} = require("../integration/helpers/postgres");
const {
  cleanupTempDirs,
  durableUnchanged,
  makeSqliteSource,
  makeTempDir,
  runStoreTools,
  sourceHashes,
  tableNames
} = require("./helpers/store-tools");

const connection = getTestPostgresConnection();
const SIGNAL_INJECT = path.resolve(__dirname, "helpers", "signal-inject.js");
const CLEANUP_FAULT_INJECT = path.resolve(__dirname, "helpers", "cleanup-fault-inject.js");

const SOURCE_KEY = "store-tools-source-key-32-bytes-aaaa";
const WRONG_KEY = "store-tools-wrong-key-32-bytes-bbbbbb";
const TARGET_KEY = "store-tools-target-key-32-bytes-cccc";

const ENV_TARGET_URL = "DATAAPI_STORE_TOOLS_TEST_TARGET_URL";
const ENV_SOURCE_KEY = "DATAAPI_STORE_TOOLS_TEST_SOURCE_KEY";
const ENV_TARGET_KEY = "DATAAPI_STORE_TOOLS_TEST_TARGET_KEY";

const TARGET_ENV = { [ENV_TARGET_URL]: connection.url, [ENV_TARGET_KEY]: TARGET_KEY };

const CACHE_BIN = path.join(defaultCacheDir(), `pgsql-${TOOL_RELEASE}`, "pgsql", "bin");
const LOCAL_PG_DUMP = path.join(CACHE_BIN, process.platform === "win32" ? "pg_dump.exe" : "pg_dump");
const LOCAL_PG_RESTORE = path.join(CACHE_BIN, process.platform === "win32" ? "pg_restore.exe" : "pg_restore");
const LOCAL_TOOLS_AVAILABLE = fs.existsSync(LOCAL_PG_DUMP) && fs.existsSync(LOCAL_PG_RESTORE);

after(() => {
  const failures = cleanupTempDirs();
  if (failures.length > 0) {
    throw new Error(`this run could not remove ${failures.length} of its own temporary directories`);
  }
});

function migrateArgs(sourceFile, schema, extra = []) {
  return [
    "migrate",
    "--sqlite",
    sourceFile,
    "--target-env",
    ENV_TARGET_URL,
    "--target-key-env",
    ENV_TARGET_KEY,
    "--schema",
    schema,
    ...extra
  ];
}

/**
 * Ends one test-owned client with a bounded wait and a real result: a client
 * whose end is not confirmed is reported to the caller instead of being
 * swallowed (review-156).
 */
async function boundedEnd(client, timeoutMs = 10000) {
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

test("unknown, repeated, missing and illegal options are refused without touching the source", async () => {
  const source = await makeSqliteSource("args", SOURCE_KEY);
  const base = migrateArgs(source.file, "dataapi_args_unused");
  const cases = [
    [[...base, "--nope", "1"], /Unknown option\. Accepted options are: --sqlite/, 2],
    [[...base, "--target-env", ENV_TARGET_URL], /'--target-env' was given more than once/, 2],
    [
      ["migrate", "--sqlite", source.file, "--target-key-env", ENV_TARGET_KEY],
      /'--target-env' is required/,
      2
    ],
    [[...base, "--total-timeout-ms", "0"], /--total-timeout-ms' must be a positive integer/, 2],
    [[...base, "--total-timeout-ms=-1"], /--total-timeout-ms' must be a positive integer/, 2],
    [[...base, "--max-records", "1.5"], /--max-records' must be a positive integer/, 2],
    [[...base, "--max-bytes", "Infinity"], /--max-bytes' must be a positive integer/, 2],
    [
      [
        "migrate",
        "--sqlite",
        source.file,
        "--target-env",
        ENV_TARGET_URL,
        "--target-key-env",
        ENV_TARGET_KEY,
        "--schema",
        "Not A Schema"
      ],
      /--schema' must be a PostgreSQL identifier/,
      2
    ],
    [["migrate", "extra", "--sqlite", source.file], /Unexpected positional argument/, 2]
  ];
  for (const [args, pattern, exitCode] of cases) {
    const run = await runStoreTools(args, { env: TARGET_ENV, timeoutMs: 30000 });
    assert.equal(run.code, exitCode, `expected exit ${exitCode} for ${args.join(" ")}: ${run.stderr}`);
    assert.match(run.stderr, pattern, `stderr for ${args.join(" ")}`);
  }

  // A real URL pasted into an environment-reference option must be refused
  // without the URL, its password or the key reaching stdout/stderr.
  const pasted = await runStoreTools(
    ["migrate", "--sqlite", source.file, "--target-env", connection.url, "--target-key-env", ENV_TARGET_KEY],
    { env: TARGET_ENV, timeoutMs: 30000 }
  );
  assert.equal(pasted.code, 2);
  const combined = `${pasted.stdout}\n${pasted.stderr}`;
  assert.match(combined, /--target-env' must be an environment variable name/);
  assert.ok(!combined.includes(connection.password), "the pasted password must not be echoed");
  assert.ok(!combined.includes("postgresql://"), "the pasted URL must not be echoed");

  // A referenced variable that is not set is a stable failure, not a silent
  // fallback to another connection.
  const missing = await runStoreTools(
    ["migrate", "--sqlite", source.file, "--target-env", "DATAAPI_STORE_TOOLS_UNSET_URL", "--target-key-env", ENV_TARGET_KEY],
    { env: TARGET_ENV, timeoutMs: 30000 }
  );
  assert.notEqual(missing.code, 0);
  assert.match(`${missing.stdout}${missing.stderr}`, /--target-env/);

  assert.ok(durableUnchanged(source.hashes, sourceHashes(source.file)), "the source must stay byte-identical");
});

test("an unsupported SQLite schema version is refused before any target work", async () => {
  await withTestSchema(connection, async ({ schema }) => {
    const dir = makeTempDir("version");
    const file = path.join(dir, "unsupported.sqlite");
    const writer = new DatabaseSync(file);
    try {
      writer.exec("CREATE TABLE placeholder (id TEXT)");
      writer.exec("PRAGMA user_version = 7");
    } finally {
      writer.close();
    }
    const before = sourceHashes(file);
    const run = await runStoreTools([...migrateArgs(file, schema), "--json"], { env: TARGET_ENV, timeoutMs: 60000 });
    assert.notEqual(run.code, 0);
    assert.match(String(run.json && run.json.message), /schema version 7 is not supported/);
    assert.ok(durableUnchanged(before, sourceHashes(file)));
    assert.deepEqual(await tableNames(connection, schema), [], "no target table may be created");
  });
});

test("a wrong target key is refused before the target schema is created", async () => {
  await withTestSchema(connection, async ({ schema }) => {
    const source = await makeSqliteSource("wrong-target-key", SOURCE_KEY);
    const run = await runStoreTools([...migrateArgs(source.file, schema), "--json"], {
      env: { [ENV_TARGET_URL]: connection.url, [ENV_TARGET_KEY]: WRONG_KEY },
      timeoutMs: 90000
    });
    assert.notEqual(run.code, 0);
    assert.match(String(run.json && run.json.message), /cannot be decrypted with the target key/);
    assert.ok(durableUnchanged(source.hashes, sourceHashes(source.file)));
    assert.deepEqual(await tableNames(connection, schema), [], "a wrong key must not create the target schema tables");
  });
});

test("a wrong source key is refused even when re-encryption was requested", async () => {
  await withTestSchema(connection, async ({ schema }) => {
    const source = await makeSqliteSource("wrong-source-key", SOURCE_KEY);
    const run = await runStoreTools(
      [...migrateArgs(source.file, schema), "--source-key-env", ENV_SOURCE_KEY, "--json"],
      {
        env: { ...TARGET_ENV, [ENV_SOURCE_KEY]: WRONG_KEY },
        timeoutMs: 90000
      }
    );
    assert.notEqual(run.code, 0);
    assert.match(String(run.json && run.json.message), /cannot be decrypted with the provided source key/);
    assert.ok(durableUnchanged(source.hashes, sourceHashes(source.file)));
    assert.deepEqual(await tableNames(connection, schema), []);
  });
});

test("a non-empty target is refused and its existing rows stay untouched", async () => {
  await withTestSchema(connection, async ({ schema }) => {
    const store = createPostgresStore({ schema, pool: pgClientConfig(connection), max: 2 });
    try {
      await store.ready;
      await store.apis.upsert({ id: "existing-api", name: "Existing" });
      const source = await makeSqliteSource("non-empty", SOURCE_KEY);
      const run = await runStoreTools(
        [...migrateArgs(source.file, schema), "--source-key-env", ENV_SOURCE_KEY, "--json"],
        { env: { ...TARGET_ENV, [ENV_SOURCE_KEY]: SOURCE_KEY }, timeoutMs: 120000 }
      );
      assert.notEqual(run.code, 0);
      assert.match(String(run.json && run.json.message), /not empty/);
      assert.equal((await store.apis.get("existing-api")).name, "Existing");
      assert.equal(await store.apis.get("snap-api"), null, "no snapshot row may be imported");
      assert.equal((await store.invocations.list({ apiId: "snap-api" })).length, 0);
      assert.ok(durableUnchanged(source.hashes, sourceHashes(source.file)));
    } finally {
      await store.close().catch(() => {});
    }
  });
});

test("an expired operation budget kills the isolated child, never imports and keeps the source intact", async () => {
  await withTestSchema(connection, async ({ schema }) => {
    const source = await makeSqliteSource("budget", SOURCE_KEY);
    const holder = new DatabaseSync(source.file);
    try {
      holder.exec("BEGIN EXCLUSIVE");
      const before = sourceHashes(source.file);
      const run = await runStoreTools(
        [
          ...migrateArgs(source.file, schema),
          "--source-key-env",
          ENV_SOURCE_KEY,
          "--total-timeout-ms",
          "3000",
          "--close-grace-ms",
          "1200",
          "--json"
        ],
        { env: { ...TARGET_ENV, [ENV_SOURCE_KEY]: SOURCE_KEY }, timeoutMs: 60000 }
      );
      assert.notEqual(run.code, 0);
      assert.equal(run.json && run.json.timedOut, true, `expected a bounded timeout, got ${run.stdout}${run.stderr}`);
      // The OUTER operation label proves the parent's watchdog ended a child
      // that the synchronous native call could not interrupt by itself.
      assert.match(String(run.json.message), /store-tools migrate exceeded its total budget/);
      assert.ok(run.elapsedMs < 30000, `the failure must stay bounded (took ${run.elapsedMs}ms)`);
      assert.ok(durableUnchanged(before, sourceHashes(source.file)), "a bounded failure must not write the source");
      assert.deepEqual(await tableNames(connection, schema), [], "the import must never have started");
    } finally {
      try {
        holder.exec("ROLLBACK");
      } catch {
        /* the lock may already be gone */
      }
      holder.close();
    }
  });
});

test("a termination signal cancels the operation, closes the child and never imports", async () => {
  await withTestSchema(connection, async ({ schema }) => {
    const source = await makeSqliteSource("signal", SOURCE_KEY);
    const holder = new DatabaseSync(source.file);
    try {
      holder.exec("BEGIN EXCLUSIVE");
      const before = sourceHashes(source.file);
      const run = await runStoreTools(
        [
          ...migrateArgs(source.file, schema),
          "--source-key-env",
          ENV_SOURCE_KEY,
          "--total-timeout-ms",
          "60000",
          "--close-grace-ms",
          "3000",
          "--json"
        ],
        {
          env: {
            ...TARGET_ENV,
            [ENV_SOURCE_KEY]: SOURCE_KEY,
            DATAAPI_STORE_TOOLS_TEST_SIGNAL: "SIGINT",
            DATAAPI_STORE_TOOLS_TEST_SIGNAL_AFTER_MS: "800"
          },
          preload: SIGNAL_INJECT,
          timeoutMs: 60000
        }
      );
      assert.equal(run.code, 130, `expected the SIGINT exit code, got ${run.code}: ${run.stderr}`);
      assert.equal(run.json && run.json.cancelled, true);
      assert.match(`${run.stdout}${run.stderr}`, /cancelled by SIGINT/);
      assert.ok(run.elapsedMs < 30000, `a cancel must be bounded (took ${run.elapsedMs}ms)`);
      assert.ok(durableUnchanged(before, sourceHashes(source.file)));
      assert.deepEqual(await tableNames(connection, schema), [], "a cancelled migration must not import");
    } finally {
      try {
        holder.exec("ROLLBACK");
      } catch {
        /* the lock may already be gone */
      }
      holder.close();
    }
  });
});

test("no output echoes the connection URL, its password, a key or snapshot content", async () => {
  await withTestSchema(connection, async ({ schema }) => {
    const source = await makeSqliteSource("redaction", SOURCE_KEY);
    const run = await runStoreTools([...migrateArgs(source.file, schema), "--json"], {
      env: { [ENV_TARGET_URL]: connection.url, [ENV_TARGET_KEY]: WRONG_KEY },
      timeoutMs: 90000
    });
    assert.notEqual(run.code, 0);
    const combined = `${run.stdout}\n${run.stderr}`;
    assert.ok(!combined.includes(connection.password), "the PostgreSQL password must never be printed");
    assert.ok(!combined.includes(WRONG_KEY), "the target key must never be printed");
    assert.ok(!combined.includes(SOURCE_KEY), "the source key must never be printed");
    assert.ok(!/postgresql:\/\//.test(combined), "no connection URL may be printed");
    assert.ok(
      !combined.includes("snapshot-plaintext-secret"),
      "no datasource plaintext from the snapshot may be printed"
    );
  });
});

test("an illegal argument never reflects arbitrary input, including a sensitive marker", async () => {
  const MARKER = "review139_TEST_SECRET_MARKER";
  const source = await makeSqliteSource("marker", SOURCE_KEY);
  const runs = [
    // An unknown option whose name carries the marker.
    ["migrate", `--${MARKER}=value`, "--json"],
    // An unknown command carrying the marker.
    [`postgresql://user:${MARKER}@127.0.0.1:5432/db`],
    // A positional argument carrying the marker.
    ["migrate", MARKER, "--json"],
    // A source path and an environment reference carrying the marker.
    ["migrate", "--sqlite", `/tmp/${MARKER}.sqlite`, "--target-env", MARKER, "--target-key-env", "K", "--json"],
    // A missing referenced variable whose name carries the marker.
    ["migrate", "--sqlite", source.file, "--target-env", MARKER, "--target-key-env", "K", "--json"],
    // An illegal budget and an illegal schema also carry it.
    ["migrate", "--sqlite", source.file, "--target-env", "A", "--target-key-env", "B", "--max-bytes", MARKER],
    ["migrate", "--sqlite", source.file, "--target-env", "A", "--target-key-env", "B", "--schema", MARKER]
  ];
  for (const args of runs) {
    const run = await runStoreTools(args, { env: TARGET_ENV, timeoutMs: 30000 });
    assert.notEqual(run.code, 0, `expected a failure for ${args[0]}`);
    const combined = `${run.stdout}\n${run.stderr}`;
    assert.ok(
      !combined.includes(MARKER),
      `the marker must never be reflected (args=${args.length} first=${String(args[0]).slice(0, 12)}): ${combined}`
    );
  }
  assert.ok(durableUnchanged(source.hashes, sourceHashes(source.file)));
});

test("the explicit local client mode refuses a mismatched pair, a wrong tool name and a missing file", async () => {
  const dir = makeTempDir("local-negatives");
  const backupFile = path.join(dir, "local.dump");
  // The tool-name refusal must be reached before any dump content is read, so
  // the restore case only needs a file that exists.
  const placeholder = path.join(dir, "placeholder.dump");
  fs.writeFileSync(placeholder, "not a real dump");
  const missingDir = path.join(os.tmpdir(), "dataapi-store-tools-absent");
  const cases = [
    [
      ["backup", "--database-env", ENV_TARGET_URL, "--out", backupFile, "--pg-dump", LOCAL_PG_DUMP],
      /--pg-dump and --pg-restore must be given together/,
      2
    ],
    [
      [
        "backup",
        "--database-env",
        ENV_TARGET_URL,
        "--out",
        backupFile,
        "--pg-dump",
        LOCAL_PG_RESTORE,
        "--pg-restore",
        LOCAL_PG_RESTORE
      ],
      /--pg-dump path must name a real/,
      2
    ],
    [
      [
        "restore",
        "--database-env",
        ENV_TARGET_URL,
        "--in",
        placeholder,
        "--pg-dump",
        LOCAL_PG_DUMP,
        "--pg-restore",
        LOCAL_PG_DUMP
      ],
      /--pg-restore path must name a real/,
      2
    ],
    [
      [
        "backup",
        "--database-env",
        ENV_TARGET_URL,
        "--out",
        backupFile,
        "--pg-dump",
        path.join(missingDir, "pg_dump.exe"),
        "--pg-restore",
        path.join(missingDir, "pg_restore.exe")
      ],
      /--pg-dump path is not a readable file/,
      1
    ]
  ];
  for (const [args, pattern, exitCode] of cases) {
    const run = await runStoreTools(args, { env: TARGET_ENV, timeoutMs: 60000 });
    assert.equal(run.code, exitCode, `expected exit ${exitCode}: ${run.stdout}${run.stderr}`);
    assert.match(`${run.stdout}${run.stderr}`, pattern);
    assert.equal(fs.existsSync(backupFile), false, "a refused run must not create a backup");
  }
});

test("the explicit local client mode backs up a real database through the named tools", async () => {
  if (!LOCAL_TOOLS_AVAILABLE) {
    // Only the Windows workspace cache ships these binaries; elsewhere the
    // refusal path above is the real, verified behaviour.
    const run = await runStoreTools(
      [
        "backup",
        "--database-env",
        ENV_TARGET_URL,
        "--out",
        path.join(makeTempDir("local-unavailable"), "x.dump"),
        "--pg-dump",
        LOCAL_PG_DUMP,
        "--pg-restore",
        LOCAL_PG_RESTORE
      ],
      { env: TARGET_ENV, timeoutMs: 60000 }
    );
    assert.notEqual(run.code, 0);
    return;
  }
  const dir = makeTempDir("local-positive");
  const backupFile = path.join(dir, "local.dump");
  const run = await runStoreTools(
    [
      "backup",
      "--database-env",
      ENV_TARGET_URL,
      "--out",
      backupFile,
      "--pg-dump",
      LOCAL_PG_DUMP,
      "--pg-restore",
      LOCAL_PG_RESTORE,
      "--json"
    ],
    { env: TARGET_ENV, timeoutMs: 300000 }
  );
  assert.equal(run.code, 0, `the local client mode must work: ${run.stdout}${run.stderr}`);
  assert.equal(run.json.toolMode, "local");
  assert.match(run.json.pgDumpVersion, /pg_dump \(PostgreSQL\) 16\./);
  assert.ok(fs.statSync(backupFile).size > 0);
});

test("a real backup whose private directory cannot be cleaned up fails loudly and keeps the published dump", async () => {
  if (!LOCAL_TOOLS_AVAILABLE) return;
  const dir = makeTempDir("cleanup-fault");
  const backupFile = path.join(dir, "cleanup.dump");
  const run = await runStoreTools(["backup", "--database-env", ENV_TARGET_URL, "--out", backupFile, "--json"], {
    env: { ...TARGET_ENV, DATAAPI_STORE_TOOLS_TEST_CLEANUP_FAULT: ".pgdump-" },
    preload: CLEANUP_FAULT_INJECT,
    timeoutMs: 300000
  });
  assert.notEqual(run.code, 0, "an unconfirmed cleanup must never be reported as a clean success");
  assert.equal(run.json && run.json.code, "STORE_TOOL_CLEANUP_FAILED");
  assert.equal(run.json && run.json.cleanupFailed, true);
  assert.equal(run.json && run.json.published, true, "the report must say the dump itself was written");
  assert.match(String(run.json && run.json.message), /could not be confirmed cleaned up/);
  assert.ok(fs.statSync(backupFile).size > 0, "the published dump must not be deleted by a cleanup failure");
  const leftovers = fs.readdirSync(dir).filter((name) => name.startsWith(".pgdump-"));
  assert.ok(leftovers.length > 0, "a private directory that could not be removed must be left in place");
});

test("a connection URL never reflects an arbitrary parameter name, fragment or invalid encoding", async () => {
  const MARKER = "review154_TEST_SECRET_MARKER";
  const source = await makeSqliteSource("url-policy", SOURCE_KEY);
  const cases = [
    [`postgresql://u:p@127.0.0.1:5432/db?${MARKER}=1`, /unsupported parameter/],
    [`postgresql://u:p@127.0.0.1:5432/db?sslmode=require&${MARKER}=1`, /unsupported parameter/],
    [`postgresql://u:p@127.0.0.1:5432/db?sslmode=require&sslmode=disable`, /repeats a connection parameter/],
    ["postgresql://u:p@127.0.0.1:5432/db?sslmode=require#frag", /must not carry a URL fragment/],
    ["postgresql://u:%zz@127.0.0.1:5432/db", /invalid percent-encoding/],
    ["postgresql://u:p@127.0.0.1:5432/db?sslmode=", /'sslmode' must be one of/],
    ["postgresql://u:p@127.0.0.1:5432/db?ssl=true&sslmode=require", /sets both 'ssl' and 'sslmode'/],
    ["postgresql://u:p@127.0.0.1:5432/db?sslmode=verify-full", /requires 'sslrootcert'/],
    ["postgresql://u:p@127.0.0.1:5432/db?sslmode=bogus", /'sslmode' must be one of/],
    ["postgresql://u:p@127.0.0.1:5432/db?sslmode=disable&sslrootcert=/tmp/x.pem", /cannot carry certificate parameters/]
  ];
  for (const [url, pattern] of cases) {
    const run = await runStoreTools(
      [
        "migrate",
        "--sqlite",
        source.file,
        "--target-env",
        "DATAAPI_STORE_TOOLS_TEST_TLS_URL",
        "--target-key-env",
        ENV_TARGET_KEY,
        "--json"
      ],
      { env: { ...TARGET_ENV, DATAAPI_STORE_TOOLS_TEST_TLS_URL: url }, timeoutMs: 60000 }
    );
    assert.notEqual(run.code, 0, `expected a refusal for ${pattern}`);
    const combined = `${run.stdout}\n${run.stderr}`;
    assert.match(combined, pattern);
    assert.ok(!combined.includes(MARKER), "an arbitrary parameter name must never be reflected");
  }
});

test("sslmode=require against a real non-TLS server fails with no artifact and no partial restore", async () => {
  const dir = makeTempDir("tls-required");
  const dumpFile = path.join(dir, "no-artifact.dump");
  const realDump = path.join(dir, "real.dump");
  const tlsRequiredUrl = `${connection.url}${connection.url.includes("?") ? "&" : "?"}sslmode=require`;
  const env = { ...TARGET_ENV, DATAAPI_STORE_TOOLS_TEST_TLS_URL: tlsRequiredUrl };

  // A real, valid dump is produced first (no sslmode) so the TLS-required
  // restore below is refused by the connection policy, not by a bad file.
  const plainBackup = await runStoreTools(
    ["backup", "--database-env", ENV_TARGET_URL, "--out", realDump, "--json"],
    { env: TARGET_ENV, timeoutMs: 300000 }
  );
  assert.equal(plainBackup.code, 0, `the real dump must be created: ${plainBackup.stdout}${plainBackup.stderr}`);

  // A backup that requires TLS against a plaintext server must fail and leave no
  // successful artifact behind.
  const backup = await runStoreTools(
    ["backup", "--database-env", "DATAAPI_STORE_TOOLS_TEST_TLS_URL", "--out", dumpFile, "--json"],
    { env, timeoutMs: 180000 }
  );
  assert.notEqual(backup.code, 0, `a TLS-required backup must fail: ${backup.stdout}${backup.stderr}`);
  assert.equal(fs.existsSync(dumpFile), false, "a failed TLS-required backup must not leave an artifact");

  // A restore that requires TLS must not touch an empty target either.
  const targetDatabase = `dataapi_tls_${crypto.randomBytes(4).toString("hex")}`;
  const { Client } = require("pg");
  const admin = new Client(pgClientConfig(connection, { database: connection.database }));
  await admin.connect();
  try {
    await admin.query(`CREATE DATABASE "${targetDatabase}"`);
  } finally {
    const closed = await boundedEnd(admin);
    if (!closed) throw new Error("the admin client used to create the target database was not confirmed closed");
  }
  const targetUrl = buildConnectionUrl({
    user: connection.user,
    password: connection.password,
    host: connection.host,
    port: connection.port,
    database: targetDatabase
  });
  try {
    const restore = await runStoreTools(
      ["restore", "--database-env", "DATAAPI_STORE_TOOLS_TEST_TLS_URL", "--in", realDump, "--json"],
      { env: { ...env, DATAAPI_STORE_TOOLS_TEST_TLS_URL: `${targetUrl}?sslmode=require` }, timeoutMs: 180000 }
    );
    assert.notEqual(restore.code, 0, `a TLS-required restore must fail: ${restore.stdout}${restore.stderr}`);
    // The failure must be the target-connection policy (the empty-target check
    // runs first), never a tool-path, process-timeout or dump-format failure.
    assert.match(
      String(restore.json && restore.json.message),
      /could not be reached with the requested connection policy/,
      "the TLS policy refusal must be reported by its own class"
    );
    const check = new Client(pgClientConfig(connection, { database: targetDatabase }));
    await check.connect();
    try {
      const objects = await check.query(
        `SELECT count(*)::int AS total FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
          WHERE n.nspname NOT IN ('pg_catalog','information_schema','pg_toast')
            AND c.relkind IN ('r','p','v','m','S','f')`
      );
      assert.equal(objects.rows[0].total, 0, "a refused restore must leave no partial structure");
    } finally {
      const closed = await boundedEnd(check);
      if (!closed) throw new Error("the verification client was not confirmed closed");
    }
  } finally {
    const cleanup = new Client(pgClientConfig(connection, { database: connection.database }));
    await cleanup.connect();
    let dropError = null;
    try {
      await cleanup.query(`DROP DATABASE IF EXISTS "${targetDatabase}" WITH (FORCE)`);
    } catch (error) {
      dropError = error;
    } finally {
      const closed = await boundedEnd(cleanup);
      if (!closed) throw dropError || new Error("the cleanup client was not confirmed closed");
    }
    if (dropError) throw dropError;
  }
});
