"use strict";

/**
 * MySQL harness lifecycle, ownership and boundary tests (review-38 / review-45).
 *
 * The guard/unit cases run everywhere. The cases that actually start a server
 * are gated on `DATAAPI_TEST_MYSQL_HARNESS=1` (set by
 * `node scripts/run-mysql-tests.js`), so a PostgreSQL run never downloads or
 * starts MySQL and the reason stays visible as an explicit skip.
 */

const assert = require("node:assert/strict");
const fs = require("node:fs");
const net = require("node:net");
const os = require("node:os");
const path = require("node:path");
const { spawn } = require("node:child_process");
const { test } = require("node:test");
const harness = require("../../scripts/lib/mysql-harness");
const { hasTestMysqlEnv } = require("../integration/helpers/mysql");

const REPO_ROOT = path.resolve(__dirname, "..", "..");
const RUNNER = path.join(REPO_ROOT, "scripts", "run-mysql-tests.js");
const EXIT_SIGNAL_CODE = { SIGTERM: 143, SIGINT: 130 };
const canStartServer = hasTestMysqlEnv() || process.env[harness.TEST_MYSQL_HARNESS_ENV] === "1";
const skipWithoutServer = canStartServer
  ? false
      : "set DATAAPI_TEST_MYSQL_HARNESS=1 (or run `node scripts/run-mysql-tests.js`) to start a real MySQL server";

/** Real mysql2 connection for every phase the test does not black-hole. */
function realFactory(cfg) {
  const { phase, ...rest } = cfg;
  void phase;
  return require("mysql2/promise").createConnection(rest);
}

function listTempDirs() {
  try {
    return fs
      .readdirSync(os.tmpdir(), { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && entry.name.startsWith("dataapi-mysql-test-"))
      .map((entry) => path.join(os.tmpdir(), entry.name));
  } catch {
    return [];
  }
}

function portIsOpen(port, timeoutMs = 1000) {
  return new Promise((resolve) => {
    const socket = net.connect({ host: "127.0.0.1", port });
    const done = (value) => {
      socket.destroy();
      resolve(value);
    };
    socket.setTimeout(timeoutMs);
    socket.once("connect", () => done(true));
    socket.once("timeout", () => done(false));
    socket.once("error", () => done(false));
  });
}

async function waitFor(predicate, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return true;
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  return predicate();
}

test("deletion guard refuses unowned, outside and marker-tampered paths", () => {
  const owned = harness.createOwnedTempDir();
  const markerPath = path.join(owned, harness.OWNER_MARKER_NAME);
  const realMarker = fs.readFileSync(markerPath, "utf8");
  assert.match(realMarker, /dataapi-mysql-harness-owner/);
  assert.equal(harness.assertRemovableTempDir(owned), owned);

  assert.throws(() => harness.assertRemovableTempDir(os.tmpdir()), /not inside the OS temp directory/);

  const unowned = fs.mkdtempSync(path.join(os.tmpdir(), "dataapi-mysql-unowned-"));
  try {
    assert.throws(() => harness.assertRemovableTempDir(unowned), /was not created by this test run/);
    assert.ok(fs.existsSync(unowned), "an unowned directory must not be touched");
  } finally {
    fs.rmSync(unowned, { recursive: true, force: true });
  }

  // A replaced marker must block deletion even for a registered path.
  fs.writeFileSync(markerPath, '{"kind":"other","token":"nope"}\n');
  assert.throws(() => harness.removeTempDir(owned), /ownership marker is missing or does not match/);
  fs.writeFileSync(markerPath, realMarker);
  assert.equal(harness.removeTempDir(owned), true, "the restored marker allows controlled cleanup");
  assert.ok(!harness.listOwnedTempDirs().includes(owned));
});

test("this module never patches child_process globally", () => {
  const childProcess = require("node:child_process");
  for (const name of ["spawn", "spawnSync", "exec", "execSync"]) {
    assert.equal(childProcess[name].name, name, `${name} must still be the original function`);
  }
  assert.equal(harness.applyWindowsHidePatch, undefined, "the global patch helper must not exist");
});

test("stage errors and evidence keep SQL, URLs and secrets out", () => {
  const driver = new Error("You have an error in your SQL syntax near 'CREATE USER ... IDENTIFIED BY sup3r-s3cret'");
  driver.code = "ER_PARSE_ERROR";
  driver.errno = 1064;
  driver.sqlState = "42000";
  const stage = harness.stageError("bootstrap", "query", driver);
  assert.equal(stage.message, "embedded MySQL bootstrap failed (query, code ER_PARSE_ERROR, sqlstate 42000)");
  assert.ok(!stage.message.includes("CREATE USER"));
  assert.ok(!stage.message.includes("sup3r-s3cret"));

  const sanitized = harness.sanitizeEvidence(
    "failed mysql://dataapi:sup3r-s3cret@127.0.0.1:3306/dataapi_test with sup3r-s3cret",
    ["sup3r-s3cret"]
  );
  assert.ok(!sanitized.includes("sup3r-s3cret"));
  assert.ok(!sanitized.includes("mysql://dataapi:"));

  assert.equal(
    harness.parseOfficialMd5("2e833921898a9a030ea6bfe81bd811bc  mysql-8.4.11-winx64.zip\n"),
    "2e833921898a9a030ea6bfe81bd811bc"
  );
  assert.equal(harness.parseOfficialMd5("no digest here"), null);
});

test("the artifact cache must stay inside the workspace", async () => {
  await assert.rejects(() => harness.ensureMysqlBinaries({ cacheDir: os.tmpdir() }), /outside the workspace/);
});

test("a chunked body over the limit is stopped early and its partial removed", async () => {
  const http = require("node:http");
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "dataapi-mysql-download-"));
  const destination = path.join(workDir, "stream.bin");
  let sentBytes = 0;
  const server = http.createServer((request, response) => {
    // No Content-Length: a chunked, effectively unbounded body.
    response.writeHead(200, { "Content-Type": "application/octet-stream" });
    const timer = setInterval(() => {
      const chunk = Buffer.alloc(32 * 1024, 7);
      sentBytes += chunk.length;
      if (!response.write(chunk)) response.once("drain", () => {});
    }, 1);
    response.on("close", () => clearInterval(timer));
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen({ host: "127.0.0.1", port: 0 }, resolve);
  });
  const port = server.address().port;

  try {
    const startedAt = Date.now();
    await assert.rejects(
      () => harness.downloadToFile(`http://127.0.0.1:${port}/stream.bin`, destination, { maxBytes: 256 * 1024, timeoutMs: 30000 }),
      (error) => {
        assert.equal(error.limitExceeded, true, "the limit must abort the download");
        return true;
      }
    );
    const elapsed = Date.now() - startedAt;
    assert.ok(elapsed < 10000, `the download must stop early (took ${elapsed} ms)`);
    assert.ok(sentBytes < 8 * 1024 * 1024, `the server must be cut off early (sent ${sentBytes} bytes)`);
    assert.equal(fs.existsSync(destination), false, "the committed file must not exist");
    const partials = fs.readdirSync(workDir).filter((name) => name.includes(".part"));
    assert.deepEqual(partials, [], "our own partial file must be removed");

    // Cancellation uses the same context and must also stop immediately.
    sentBytes = 0;
    await assert.rejects(
      () =>
        harness.downloadToFile(`http://127.0.0.1:${port}/stream.bin`, destination, {
          maxBytes: 16 * 1024 * 1024,
          timeoutMs: 30000,
          shouldCancel: () => true
        }),
      (error) => {
        assert.equal(error.cancelled, true);
        return true;
      }
    );
    assert.ok(sentBytes < 512 * 1024, `cancellation must stop the body early (sent ${sentBytes} bytes)`);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(workDir, { recursive: true, force: true });
  }
});

test("real server lifecycle: version, admin probe, graceful stop and no leftovers", { skip: skipWithoutServer }, async () => {
  const instance = await harness.startEmbeddedMysql();
  try {
    assert.match(String(instance.version), /^8\.4\.11/);
    assert.equal(instance.bindAddress, "127.0.0.1");
    assert.equal(instance.host, "127.0.0.1");
    assert.ok(instance.databases.includes(instance.database));
    assert.ok(fs.existsSync(path.join(instance.tempDir, harness.OWNER_MARKER_NAME)));
    assert.equal(await portIsOpen(instance.port), true, "the server must be listening while started");

    const stop = await instance.stop();
    assert.deepEqual(stop, { removed: true, graceful: true, forcedKill: false });
    assert.equal(fs.existsSync(instance.tempDir), false, "the temporary data directory must be removed");
    assert.equal(await portIsOpen(instance.port), false, "the port must be released");
    assert.equal(harness.listOwnedTempDirs().length, 0, "no owned directory may remain");

    // Repeating stop is safe, and a late connection cannot resurrect anything.
    await instance.stop();
    await assert.rejects(async () => {
      const mysql = require("mysql2/promise");
      const connection = await mysql.createConnection({
        host: "127.0.0.1",
        port: instance.port,
        user: instance.user,
        password: "not-the-password",
        connectTimeout: 2000
      });
      await connection.end();
    });
    assert.equal(await portIsOpen(instance.port), false);
  } finally {
    await instance.stop().catch(() => {});
  }
});

test("port conflict, probe failure and cancellation all clean up", { skip: skipWithoutServer }, async (t) => {
  await t.test("port already in use", async () => {
    const blocker = net.createServer();
    await new Promise((resolve, reject) => {
      blocker.once("error", reject);
      blocker.listen({ host: "127.0.0.1", port: 0 }, resolve);
    });
    const port = blocker.address().port;
    const before = listTempDirs().length;
    try {
      await assert.rejects(() => harness.startEmbeddedMysql({ port, startupTimeoutMs: 60000 }), (error) => {
        assert.ok(error instanceof Error);
        assert.equal(error.tempDirRemoved, true, "a failed start must remove its temporary directory");
        return true;
      });
      assert.equal(harness.listOwnedTempDirs().length, 0);
      assert.equal(listTempDirs().length, before, "no temporary directory may be left behind");
    } finally {
      await new Promise((resolve) => blocker.close(resolve));
    }
  });

  await t.test("probe failure", async () => {
    await assert.rejects(
      () =>
        harness.startEmbeddedMysql({
          probe: async () => {
            throw new Error("injected probe failure");
          }
        }),
      (error) => {
        assert.ok(
          error.probeFailed === true || error.probeTimeout === true,
          `the probe must be reported as failed or timed out (got phase=${error.phase} category=${error.category})`
        );
        assert.equal(error.tempDirRemoved, true);
        return true;
      }
    );
    assert.equal(harness.listOwnedTempDirs().length, 0);
  });

  await t.test("cancellation before handoff", async () => {
    await assert.rejects(
      () => harness.startEmbeddedMysql({ shouldCancel: () => true }),
      (error) => {
        assert.equal(error.cancelled, true);
        assert.equal(error.tempDirRemoved, true);
        return true;
      }
    );
    assert.equal(harness.listOwnedTempDirs().length, 0);
  });

  await t.test("abort after the server accepted real SQL", async () => {
    let cancel = false;
    let port = null;
    await assert.rejects(
      () =>
        harness.startEmbeddedMysql({
          shouldCancel: () => cancel,
          probe: async ({ host, port: probePort, user, password, database }) => {
            const mysql = require("mysql2/promise");
            const connection = await mysql.createConnection({
              host,
              port: probePort,
              user,
              password,
              database,
              connectTimeout: 10000
            });
            try {
              const [rows] = await connection.query("SELECT VERSION() AS version");
              assert.match(String(rows[0].version), /^8\.4\./);
            } finally {
              await connection.end();
            }
            port = probePort;
            cancel = true; // abort at the handoff boundary, server still running
            return { version: "8.4.11" };
          }
        }),
      (error) => {
        assert.equal(error.cancelled, true);
        assert.equal(error.tempDirRemoved, true);
        return true;
      }
    );
    assert.equal(harness.listOwnedTempDirs().length, 0);
    if (port) assert.equal(await portIsOpen(port), false, "the aborted server must not stay listening");
  });
});

test("client-side deadlines destroy black-holed connections", { skip: skipWithoutServer }, async (t) => {
  await t.test("a connect that never settles is bounded and the late connection destroyed", async () => {
    const destroyed = [];
    let resolveLate = null;
    const late = new Promise((resolve) => {
      resolveLate = resolve;
    });
    await assert.rejects(
      () =>
        harness.startEmbeddedMysql({
          probeTimeoutMs: 500,
          queryTimeoutMs: 500,
          connectionFactory: (cfg) => (cfg.phase === "version probe" ? late : realFactory(cfg))
        }),
      (error) => {
        assert.ok(
          error.probeFailed === true || error.probeTimeout === true,
          `the probe must be reported as failed or timed out (phase=${error.phase} category=${error.category})`
        );
        assert.equal(error.tempDirRemoved, true, `cleanup failed: ${error.message}`);
        return true;
      }
    );
    // The connection that arrives after the deadline must be destroyed.
    resolveLate({ query: async () => [[], []], end: async () => {}, destroy: () => destroyed.push("late") });
    assert.equal(
      await waitFor(() => destroyed.length === 1, 10000),
      true,
      `the late connection must be destroyed (destroyed=${JSON.stringify(destroyed)})`
    );
  });

  await t.test("a query that never settles is bounded and its connection destroyed", async () => {
    const destroyed = [];
    await assert.rejects(
      () =>
        harness.startEmbeddedMysql({
          queryTimeoutMs: 500,
          connectionFactory: (cfg) => {
            if (cfg.phase !== "version probe") return realFactory(cfg);
            return {
              query: () => new Promise(() => {}),
              end: async () => {},
              destroy: () => destroyed.push("query")
            };
          }
        }),
      (error) => {
        assert.equal(error.probeFailed, true);
        return true;
      }
    );
    assert.deepEqual(destroyed, ["query"]);
  });

  await t.test("an end() that never settles is bounded and the connection destroyed", async () => {
    const destroyed = [];
    const instance = await harness.startEmbeddedMysql({
      queryTimeoutMs: 400,
      connectionFactory: (cfg) => {
        if (cfg.phase !== "version probe") return realFactory(cfg);
        return {
          query: async (sql) => {
            if (/VERSION\(\)/.test(sql)) {
              return [
                [
                  {
                    version: "8.4.11",
                    version_comment: "fake",
                    port: cfg.port,
                    bind_address: "127.0.0.1",
                    datadir: "fake",
                    current_user_name: "fake@127.0.0.1"
                  }
                ],
                []
              ];
            }
            if (/SHOW DATABASES/.test(sql)) return [[{ Database: "dataapi_test" }], []];
            if (/SELECT note/.test(sql)) return [[{ note: "ok" }], []];
            return [[], []];
          },
          end: () => new Promise(() => {}),
          destroy: () => destroyed.push("end")
        };
      }
    });
    try {
      assert.match(String(instance.version), /^8\.4\.11/);
      assert.deepEqual(destroyed, ["end"], "the black-holed end() must be destroyed within the budget");
    } finally {
      await instance.stop();
    }
  });
});

test("a failed stop is not cached and a retry succeeds", { skip: skipWithoutServer }, async () => {
  let failures = 1;
  const instance = await harness.startEmbeddedMysql({
    beforeStop: () => {
      if (failures > 0) {
        failures -= 1;
        const error = new Error("injected stop failure");
        error.code = "INJECTED_STOP_FAILURE";
        throw error;
      }
    }
  });
  await assert.rejects(() => instance.stop(), /injected stop failure/);
  assert.equal(fs.existsSync(instance.tempDir), true, "the data directory must be kept for a retry");
  const stop = await instance.stop();
  assert.equal(stop.removed, true);
  assert.equal(fs.existsSync(instance.tempDir), false);
  assert.equal(harness.listOwnedTempDirs().length, 0);
});

test("strict entry point fails fast without preparing a server", async () => {
  const before = listTempDirs().length;
  const env = { ...process.env };
  delete env[harness.TEST_MYSQL_URL_ENV];
  delete env[harness.TEST_MYSQL_HARNESS_ENV];
  const result = await new Promise((resolve) => {
    const child = spawn(process.execPath, [RUNNER, "--strict-env"], {
      cwd: REPO_ROOT,
      env,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"]
    });
    let stderr = "";
    child.stderr.on("data", (chunk) => {
      stderr += chunk.toString("utf8");
    });
    child.once("close", (code) => resolve({ code, stderr }));
  });
  assert.equal(result.code, 1);
  assert.match(result.stderr, /DATAAPI_TEST_MYSQL_URL is not configured/);
  assert.equal(listTempDirs().length, before, "a strict run must not create a data directory");
});

test("the runner's signal bridge forwards the signal and reports 143/130", () => {
  const runner = require("../../scripts/run-mysql-tests.js");
  const bridge = runner.createSignalBridge();
  const received = [];
  const fakeChild = { kill: (signal) => received.push(signal) };
  bridge.attach(fakeChild);
  try {
    process.emit("SIGTERM");
    assert.deepEqual(received, ["SIGTERM"]);
    assert.equal(bridge.requestedSignal, "SIGTERM");
    assert.equal(EXIT_SIGNAL_CODE[bridge.requestedSignal], 143);
  } finally {
    bridge.dispose();
  }

  const second = runner.createSignalBridge();
  const signals = [];
  second.attach({ kill: (signal) => signals.push(signal) });
  try {
    process.emit("SIGINT");
    assert.deepEqual(signals, ["SIGINT"]);
    assert.equal(EXIT_SIGNAL_CODE[second.requestedSignal], 130);
  } finally {
    second.dispose();
  }
});

test("a signal during preparation unwinds through the runner cleanup path", { skip: skipWithoutServer }, async () => {
  const before = new Set(listTempDirs());
  const child = spawn(process.execPath, [RUNNER, "--embedded", "tests/mysql-harness/does-not-exist.test.js"], {
    cwd: REPO_ROOT,
    env: {
      ...process.env,
      DATAAPI_TEST_MYSQL_SIGNAL: "SIGTERM",
      DATAAPI_TEST_MYSQL_SIGNAL_AFTER_MS: "1500"
    },
    windowsHide: true,
    stdio: ["ignore", "pipe", "pipe"]
  });
  child.stdout.on("data", () => {});
  child.stderr.on("data", () => {});
  try {
    const exitCode = await new Promise((resolve) => {
      child.once("close", (code, signal) => resolve(signal ? EXIT_SIGNAL_CODE[signal] : code));
    });
    assert.equal(exitCode, 143, "an internally emitted SIGTERM must be reported as 143");
    const leftovers = listTempDirs().filter((dir) => !before.has(dir));
    assert.deepEqual(leftovers, [], "no temporary data directory may be left behind");
    assert.equal(
      fs.existsSync(path.join(harness.defaultCacheDir(), ".extract.lock")),
      false,
      "the extraction lock must be released"
    );
  } finally {
    if (child.exitCode === null) child.kill("SIGKILL");
  }
});

test("SIGTERM delivered to the runner stops the server and removes its data directory", {
  skip:
    process.platform === "win32"
      ? "Windows terminates a process instead of delivering SIGTERM, so a child cannot run its cleanup; the bridge and abort cases cover this path here"
      : skipWithoutServer
}, async () => {
  const before = new Set(listTempDirs());
  const child = spawn(
    process.execPath,
    [RUNNER, "--embedded", "tests/integration/mysql-harness-does-not-exist.test.js"],
    { cwd: REPO_ROOT, env: { ...process.env }, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] }
  );
  let stdout = "";
  child.stdout.on("data", (chunk) => {
    stdout += chunk.toString("utf8");
  });
  child.stderr.on("data", () => {});

  try {
    const deadline = Date.now() + 180000;
    let created = null;
    while (Date.now() < deadline) {
      created = listTempDirs().find((dir) => !before.has(dir));
      if (created && /listening on 127\.0\.0\.1:\d+/.test(stdout)) break;
      if (child.exitCode !== null) break;
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
    assert.ok(created, "the runner must create a temporary data directory");
    assert.match(stdout, /listening on 127\.0\.0\.1:\d+/, "the local server must reach a listening state");

    child.kill("SIGTERM");
    const exitCode = await new Promise((resolve) => {
      child.once("close", (code, signal) => resolve(signal ? EXIT_SIGNAL_CODE[signal] : code));
    });
    assert.equal(exitCode, 143, "SIGTERM must be reported as 143");

    assert.deepEqual(await harness.findOwnedProcessIds(created), [], "no owned MySQL process may remain");
    assert.equal(await waitFor(() => !fs.existsSync(created), 30000), true, "the data directory must be removed");
  } finally {
    if (child.exitCode === null) child.kill("SIGKILL");
  }
});
