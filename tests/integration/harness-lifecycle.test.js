"use strict";

/**
 * Guardrails for the real-PostgreSQL test harness (review H01/H02 + I01/I02).
 *
 * Each case asserts only on resources created by that very case: the absolute
 * temp directory it received through `onTempDirCreated`, its own server pid and
 * its own port. Other processes (parallel test files, the runner's own instance,
 * other agents) may create and remove their own `dataapi-pg-test-*` directories
 * at any time and must not influence the result.
 *
 * Real binaries are used throughout; nothing is mocked or replaced by an
 * in-memory engine.
 */

const { test } = require("node:test");
const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const fs = require("node:fs");
const net = require("node:net");
const os = require("node:os");
const path = require("node:path");
const {
  assertRemovableTempDir,
  findOwnedProcessIds,
  forceKillProcessTree,
  isChildClosed,
  isPidAlive,
  listOwnedTempDirs,
  removeTempDir,
  startEmbeddedPostgres,
  waitForChildClose
} = require("../../scripts/lib/postgres-harness");

const childProcess = require("node:child_process");

/**
 * Replace `child_process.spawnSync` only for the process-enumeration command, so
 * the real `findOwnedProcessIds` entry point (not an injected adapter) sees the
 * controlled result. Every other helper call is delegated unchanged.
 */
async function withStubbedEnumeration(stubResult, run) {
  const original = childProcess.spawnSync;
  const enumerationCommand = process.platform === "win32" ? "powershell.exe" : "ps";
  childProcess.spawnSync = function stubbedSpawnSync(file, args, options) {
    if (file === enumerationCommand) {
      return typeof stubResult === "function" ? stubResult() : stubResult;
    }
    return original.call(this, file, args, options);
  };
  try {
    return await run();
  } finally {
    childProcess.spawnSync = original;
  }
}

/**
 * Report a different platform to the real harness entry point for the duration of
 * one check, so the POSIX enumeration branch is exercisable on Windows without a
 * Linux machine. Restored even when the check throws.
 */
async function withPlatform(platform, run) {
  const descriptor = Object.getOwnPropertyDescriptor(process, "platform");
  Object.defineProperty(process, "platform", { value: platform, configurable: true, enumerable: true });
  try {
    return await run();
  } finally {
    Object.defineProperty(process, "platform", descriptor);
  }
}

function waitForClose(child) {
  return new Promise((resolve) => child.once("close", resolve));
}

function captureTempDir() {
  const state = { tempDir: null };
  return {
    state,
    onTempDirCreated: (tempDir) => {
      state.tempDir = path.resolve(tempDir);
    }
  };
}

function isOwned(tempDir) {
  return listOwnedTempDirs().includes(path.resolve(tempDir));
}

/** assert.rejects resolves with undefined, so capture the failure object explicitly. */
async function expectRejection(run) {
  let captured = null;
  await assert.rejects(run, (error) => {
    captured = error;
    return true;
  });
  return captured;
}

function canConnect(port, timeoutMs = 2000) {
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

async function listenOnLoopback() {
  const server = net.createServer();
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen({ host: "127.0.0.1", port: 0 }, resolve);
  });
  return { server, port: server.address().port };
}

test("harness deletion guard refuses paths it does not own", async () => {
  const tempRoot = path.resolve(os.tmpdir());
  const unowned = path.resolve(fs.mkdtempSync(path.join(tempRoot, "dataapi-unowned-guard-")));
  const outside = path.resolve(tempRoot, "..", "dataapi-outside-guard");
  try {
    assert.throws(() => assertRemovableTempDir(tempRoot), /Refusing to delete/);
    assert.throws(() => removeTempDir(tempRoot), /Refusing to delete/);
    assert.throws(() => removeTempDir(unowned), /not created by this test run/);
    assert.throws(() => removeTempDir(outside), /Refusing to delete/);
    assert.ok(fs.existsSync(unowned), "an unowned directory must not be touched");
  } finally {
    fs.rmSync(unowned, { recursive: true, force: true });
  }
});

test("initdb failure removes only its own data directory", async () => {
  const capture = captureTempDir();
  const failure = await expectRejection(() =>
    startEmbeddedPostgres({
      initdbFlags: ["--dataapi-definitely-invalid-flag"],
      cleanupTimeoutMs: 5000,
      onTempDirCreated: capture.onTempDirCreated
    })
  );

  assert.equal(failure.tempDir, capture.state.tempDir);
  assert.equal(failure.tempDirRemoved, true);
  assert.equal(fs.existsSync(capture.state.tempDir), false, "own temp directory must be gone");
  assert.equal(isOwned(capture.state.tempDir), false, "ownership must be released after deletion");
});

test("server startup failure (port already in use) releases its own process and directory", async () => {
  const { server, port } = await listenOnLoopback();
  const capture = captureTempDir();

  try {
    const failure = await expectRejection(() =>
      startEmbeddedPostgres({ port, cleanupTimeoutMs: 5000, onTempDirCreated: capture.onTempDirCreated })
    );

    assert.equal(failure.tempDir, capture.state.tempDir);
    assert.equal(failure.tempDirRemoved, true);
    assert.equal(fs.existsSync(capture.state.tempDir), false, "own temp directory must be gone");
    assert.equal(isOwned(capture.state.tempDir), false, "ownership must be released after deletion");
    assert.equal(await canConnect(port), true, "the port still belongs to this test's blocker, not to a leftover server");
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test("probe failure after a successful start stops its own server and removes its directory", async () => {
  const { server, port } = await listenOnLoopback();
  await new Promise((resolve) => server.close(resolve));
  const capture = captureTempDir();

  const failure = await expectRejection(() =>
    startEmbeddedPostgres({
      port,
      cleanupTimeoutMs: 8000,
      onTempDirCreated: capture.onTempDirCreated,
      probe: async () => {
        throw new Error("injected probe failure");
      }
    })
  );

  assert.equal(failure.tempDir, capture.state.tempDir);
  assert.equal(failure.tempDirRemoved, true);
  assert.equal(fs.existsSync(capture.state.tempDir), false, "own temp directory must be gone");
  assert.equal(isOwned(capture.state.tempDir), false, "ownership must be released after deletion");
  assert.ok(failure.serverPid, "the started server pid must be recorded");
  assert.equal(isPidAlive(failure.serverPid), false, "the server process must be gone");
  assert.equal(await canConnect(port), false, "the server must not keep listening");
});

test("cleanup of a failed start does not touch another live instance", async () => {
  const live = await startEmbeddedPostgres();
  const liveDir = path.resolve(live.tempDir);

  try {
    assert.equal(fs.existsSync(liveDir), true);
    assert.equal(isOwned(liveDir), true);
    assert.equal(isPidAlive(live.pid), true);

    const capture = captureTempDir();
    const failure = await expectRejection(() =>
      startEmbeddedPostgres({
        initdbFlags: ["--dataapi-definitely-invalid-flag"],
        onTempDirCreated: capture.onTempDirCreated
      })
    );

    assert.notEqual(capture.state.tempDir, liveDir);
    assert.equal(fs.existsSync(capture.state.tempDir), false, "the failed start must remove only its own directory");
    assert.equal(isOwned(capture.state.tempDir), false);
    assert.equal(failure.tempDirRemoved, true);

    assert.equal(fs.existsSync(liveDir), true, "the live instance directory must survive");
    assert.equal(isOwned(liveDir), true, "the live instance must keep its ownership");
    assert.equal(isPidAlive(live.pid), true, "the live instance process must keep running");
    assert.equal(await canConnect(live.port), true, "the live instance must keep listening");
  } finally {
    await live.stop();
  }

  assert.equal(fs.existsSync(liveDir), false, "the live instance cleans up when stopped");
  assert.equal(isOwned(liveDir), false);
});

test("refuses to delete its data directory until the process is confirmed gone, then retries", async () => {
  const realIsAlive = (pid) => isPidAlive(pid);
  const adapters = { isAlive: realIsAlive };
  const handle = await startEmbeddedPostgres({ adapters });
  const handleDir = path.resolve(handle.tempDir);

  try {
    // Simulate a process that cannot be confirmed dead: deletion must be refused
    // and ownership kept so a later stop() can retry.
    adapters.isAlive = () => true;
    await assert.rejects(() => handle.stop(), /still running|could not be terminated/);
    assert.equal(fs.existsSync(handleDir), true, "data directory must survive an unconfirmed kill");
    assert.equal(isOwned(handleDir), true, "ownership must be retained for retry");
    assert.doesNotThrow(() => assertRemovableTempDir(handleDir), "the retained directory stays retryable");

    // Retry with the real liveness probe: the process is really gone, so the
    // directory is removed and ownership released.
    adapters.isAlive = realIsAlive;
    await handle.stop();
    assert.equal(fs.existsSync(handleDir), false, "retry must remove the data directory");
    assert.equal(isOwned(handleDir), false, "retry must release ownership");
  } finally {
    adapters.isAlive = realIsAlive;
    if (isOwned(handleDir)) await handle.stop().catch(() => {});
  }
});

test("concurrent stop() calls share one teardown and never double-remove the directory", async () => {
  const handle = await startEmbeddedPostgres();
  const handleDir = path.resolve(handle.tempDir);

  try {
    const results = await Promise.all([handle.stop(), handle.stop(), handle.stop()]);
    assert.deepEqual(results, [true, true, true]);
    assert.equal(fs.existsSync(handleDir), false, "the data directory must be removed exactly once");
    assert.equal(isOwned(handleDir), false, "ownership must be released once");
    await assert.doesNotReject(() => handle.stop(), "stop() stays idempotent");
  } finally {
    if (isOwned(handleDir)) await handle.stop().catch(() => {});
  }
});

test("real process enumeration rejects a POSIX pid row that is missing its command", async () => {
  const probeDir = path.resolve(path.join(os.tmpdir(), "dataapi-pg-test-enumeration-pidonly"));
  const pidOnlyRow = { error: null, status: 0, signal: null, stdout: "123\n", stderr: "" };

  // Controlled POSIX output through the real entry point: a pid without a command
  // is not the documented `pid=,args=` format, so the snapshot is incomplete and
  // must never be read as a clean machine. Exercised on Windows by reporting the
  // Linux platform to the helper for this one check.
  await withPlatform("linux", () =>
    withStubbedEnumeration(pidOnlyRow, () => {
      assert.throws(
        () => findOwnedProcessIds(probeDir),
        /could not enumerate owned PostgreSQL processes/,
        "a pid without a command cannot prove that no owned process remains"
      );
    })
  );

  // Control: the same POSIX branch still accepts a genuinely empty result.
  await withPlatform("linux", () =>
    withStubbedEnumeration({ error: null, status: 0, signal: null, stdout: "\n", stderr: "" }, () => {
      assert.deepEqual(findOwnedProcessIds(probeDir), []);
    })
  );
});

test("cancellation before initdb aborts startup and removes only its own directory", async () => {
  const capture = captureTempDir();
  const failure = await expectRejection(() =>
    startEmbeddedPostgres({
      onTempDirCreated: capture.onTempDirCreated,
      shouldCancel: () => true
    })
  );

  assert.equal(failure.cancelled, true);
  assert.equal(failure.tempDir, capture.state.tempDir);
  assert.equal(failure.tempDirRemoved, true);
  assert.equal(fs.existsSync(capture.state.tempDir), false, "cancelled startup must remove its own directory");
  assert.equal(isOwned(capture.state.tempDir), false);
});

test("cancellation after the server started stops the owned cluster and cleans up", async () => {
  const capture = captureTempDir();
  let checks = 0;
  const failure = await expectRejection(() =>
    startEmbeddedPostgres({
      cleanupTimeoutMs: 8000,
      onTempDirCreated: capture.onTempDirCreated,
      // Phase boundaries: 1 = before initdb, 2 = after initdb, 3 = after the
      // server started, 4 = after database creation. Cancel at 3.
      shouldCancel: () => ++checks >= 3
    })
  );

  assert.equal(failure.cancelled, true);
  assert.equal(failure.tempDir, capture.state.tempDir);
  assert.equal(failure.tempDirRemoved, true);
  assert.equal(fs.existsSync(capture.state.tempDir), false, "cancelled startup must remove its own directory");
  assert.equal(isOwned(capture.state.tempDir), false);
  assert.ok(failure.serverPid, "the started server pid must be recorded");
  assert.equal(isPidAlive(failure.serverPid), false, "the started server must be stopped");
});

test("runner cleans up its owned cluster when a termination signal arrives during startup", async () => {
  const runnerPath = path.join(__dirname, "..", "..", "scripts", "run-pg-tests.js");
  const child = spawn(
    process.execPath,
    [runnerPath, "--embedded", "tests/integration/dataapi-injected-cancel-should-not-run.test.js"],
    {
      cwd: path.join(__dirname, "..", ".."),
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
      env: {
        ...process.env,
        // Test-only injection: Windows cannot deliver POSIX signals; CI covers real signals.
        DATAAPI_PG_TEST_INJECT_SIGNAL: "SIGTERM",
        DATAAPI_PG_TEST_INJECT_SIGNAL_AFTER_MS: "1500"
      }
    }
  );

  let output = "";
  child.stdout.on("data", (chunk) => {
    output += chunk;
  });
  child.stderr.on("data", (chunk) => {
    output += chunk;
  });

  const exitCode = await new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("close", (code) => resolve(code));
  });

  assert.equal(exitCode, 143, `runner must exit with the SIGTERM code, output:\n${output}`);
  const match = output.match(/temp dir (removed|kept): (.+)$/m);
  assert.ok(match, `runner must report its own temp dir, output:\n${output}`);
  assert.equal(match[1], "removed", "the cancelled startup must remove its temp directory");
  const reportedDir = match[2].trim();
  assert.ok(path.resolve(reportedDir).startsWith(path.resolve(os.tmpdir()) + path.sep), "reported dir must be in temp");
  assert.equal(fs.existsSync(reportedDir), false, "the runner's own temp dir must be gone");
});

test("startup deadline options are strictly validated", async () => {
  for (const invalid of [0, -1, 1.5, "abc", Number.NaN, Number.POSITIVE_INFINITY]) {
    await assert.rejects(
      () => startEmbeddedPostgres({ startupTimeoutMs: invalid }),
      /startupTimeoutMs must be a positive finite integer/,
      `startupTimeoutMs=${String(invalid)} must be rejected`
    );
  }
  await assert.rejects(
    () => startEmbeddedPostgres({ probeTimeoutMs: 0 }),
    /probeTimeoutMs must be a positive finite integer/
  );
  assert.deepEqual(listOwnedTempDirs(), [], "invalid options must not create any temp directory");
});

test("probe limit aborts a hanging probe and releases its client, server and directory", async () => {
  const capture = captureTempDir();
  let probedPort = null;

  const failure = await expectRejection(() =>
    startEmbeddedPostgres({
      // Generous total startup budget; the probe has its own short limit.
      startupTimeoutMs: 120000,
      probeTimeoutMs: 1500,
      cleanupTimeoutMs: 8000,
      onTempDirCreated: capture.onTempDirCreated,
      probe: async ({ port, user, password, database }) => {
        probedPort = port;
        const { Client } = require("pg");
        const client = new Client({ host: "127.0.0.1", port, user, password, database });
        client.on("error", () => {});
        await client.connect();
        // Hang forever: the probe limit must end this step.
        return new Promise(() => {});
      }
    })
  );

  assert.equal(failure.probeTimeout, true, "the probe limit must be reported separately from the startup deadline");
  assert.equal(failure.startupTimeout, false);
  assert.equal(failure.cancelled, false);
  assert.match(failure.message, /version probe exceeded its 1500 ms probe limit/);
  assert.equal(failure.tempDir, capture.state.tempDir);
  assert.equal(failure.tempDirRemoved, true);
  assert.equal(fs.existsSync(capture.state.tempDir), false, "probe-limit cleanup must remove its own directory");
  assert.equal(isOwned(capture.state.tempDir), false);
  assert.ok(failure.serverPid, "the started server pid must be recorded");
  assert.equal(isPidAlive(failure.serverPid), false, "the server must be stopped before deletion");
  assert.equal(await canConnect(probedPort), false, "the server socket must be released");
});

test("startup deadline bounds early phases and terminates the owned initdb child", async () => {
  const capture = captureTempDir();
  const failure = await expectRejection(() =>
    startEmbeddedPostgres({
      startupTimeoutMs: 100,
      cleanupTimeoutMs: 8000,
      onTempDirCreated: capture.onTempDirCreated
    })
  );

  assert.equal(failure.startupTimeout, true);
  assert.match(failure.message, /deadline during (module import|initdb)/);
  assert.equal(failure.tempDir, capture.state.tempDir);
  assert.equal(failure.tempDirRemoved, true, "owned initdb children must be terminated before deletion");
  assert.equal(fs.existsSync(capture.state.tempDir), false, "deadline cleanup must remove its own directory");
  assert.equal(isOwned(capture.state.tempDir), false);
});

test("cancellation takes precedence over the startup deadline", async () => {
  const capture = captureTempDir();
  const failure = await expectRejection(() =>
    startEmbeddedPostgres({
      startupTimeoutMs: 60000,
      onTempDirCreated: capture.onTempDirCreated,
      shouldCancel: () => true
    })
  );

  assert.equal(failure.cancelled, true);
  assert.equal(failure.startupTimeout, false);
  assert.equal(failure.tempDirRemoved, true);
  assert.equal(fs.existsSync(capture.state.tempDir), false);
});

test("stopping one instance does not touch another instance in the same process", async () => {
  const first = await startEmbeddedPostgres();
  const second = await startEmbeddedPostgres();
  const firstDir = path.resolve(first.tempDir);
  const secondDir = path.resolve(second.tempDir);

  try {
    assert.notEqual(firstDir, secondDir);
    assert.equal(isPidAlive(second.pid), true);
    assert.equal(await canConnect(second.port), true);

    await first.stop();

    assert.equal(fs.existsSync(firstDir), false, "the stopped instance removes its own directory");
    assert.equal(isOwned(firstDir), false);
    assert.equal(await canConnect(first.port), false, "the stopped instance releases its port");

    assert.equal(fs.existsSync(secondDir), true, "the other instance keeps its directory");
    assert.equal(isOwned(secondDir), true, "the other instance keeps its ownership");
    assert.equal(isPidAlive(second.pid), true, "the other instance keeps running");
    assert.equal(await canConnect(second.port), true, "the other instance keeps listening");
  } finally {
    if (isOwned(secondDir)) await second.stop().catch(() => {});
  }

  assert.equal(fs.existsSync(secondDir), false, "the second instance cleans up when stopped");
  assert.equal(isOwned(secondDir), false);
});

test("harness lifecycle finishes and exits naturally without process.exit", async () => {
  const probePath = path.join(__dirname, "..", "..", "scripts", "lib", "pg-lifecycle-probe.js");
  const probe = spawn(process.execPath, [probePath], {
    cwd: path.join(__dirname, "..", ".."),
    windowsHide: true,
    stdio: ["ignore", "pipe", "pipe"]
  });

  let output = "";
  probe.stdout.on("data", (chunk) => {
    output += chunk;
  });
  probe.stderr.on("data", (chunk) => {
    output += chunk;
  });

  const outcome = await new Promise((resolve) => {
    const timer = setTimeout(() => {
      probe.kill("SIGKILL");
      resolve("timeout");
    }, 180000);
    probe.once("close", (code) => {
      clearTimeout(timer);
      resolve(code);
    });
  });

  assert.equal(outcome, 0, `probe must exit naturally within the deadline, output:\n${output}`);
  assert.match(output, /PROBE_RESULTS start-stop,cancel:true,probe:true/, `unexpected results:\n${output}`);
  assert.match(output, /PROBE_BEFORE_EXIT/, `the event loop must drain naturally, output:\n${output}`);
});

test("close state is detected for children that closed before we subscribed", async () => {
  // Positive 1: the exact shape from the failure report (stdio ignore, subscribe after close).
  const ignored = spawn(process.execPath, ["-e", "0"], { stdio: "ignore", windowsHide: true });
  await waitForClose(ignored);
  assert.equal(ignored._closed, undefined, "Node 22 does not expose a _closed flag");
  assert.equal(isChildClosed(ignored), true, "an exited child with no pipes counts as closed");
  assert.equal(await waitForChildClose(ignored, 25), true, "waitForChildClose must not depend on replaying close");

  // Positive 2: piped child whose streams already finished.
  const piped = spawn(process.execPath, ["-e", "console.log('ok')"], {
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true
  });
  piped.stdout.resume();
  piped.stderr.resume();
  await waitForClose(piped);
  assert.equal(isChildClosed(piped), true, "an exited child with finished pipes counts as closed");
  assert.equal(await waitForChildClose(piped, 25), true);

  // Negative control: a still running child must never be reported closed.
  const running = spawn(process.execPath, ["-e", "setTimeout(() => {}, 5000)"], {
    stdio: "ignore",
    windowsHide: true
  });
  try {
    await new Promise((resolve) => setTimeout(resolve, 300));
    assert.equal(isChildClosed(running), false, "a running child is not closed");
    assert.equal(await waitForChildClose(running, 100), false, "the wait must be bounded and report failure");
  } finally {
    running.kill("SIGKILL");
    await waitForClose(running).catch(() => {});
  }
  assert.equal(isChildClosed(running), true, "the child is closed once it really exits");
});

test("pre-delete ownership proof keeps the directory when the process lookup is unknown", async () => {
  const adapters = {
    findOwnedProcessIds: () => {
      throw new Error("process enumeration unavailable");
    }
  };
  const handle = await startEmbeddedPostgres({ adapters });
  const handleDir = path.resolve(handle.tempDir);

  try {
    const failure = await expectRejection(() => handle.stop());
    assert.match(failure.message, /enumeration unavailable/);
    assert.equal(failure.tempDirRemoved, false, "an unknown lookup result must not report removal");
    // Real ordering evidence: the directory is still there, so it was not deleted
    // before the ownership proof succeeded.
    assert.equal(fs.existsSync(handleDir), true, "the directory must survive an unknown lookup result");
    assert.equal(isOwned(handleDir), true, "ownership must be kept for a later retry");

    // Retry with the real enumeration: the machine is clean, so it now succeeds.
    delete adapters.findOwnedProcessIds;
    await handle.stop();
    assert.equal(fs.existsSync(handleDir), false, "the retry removes the directory");
    assert.equal(isOwned(handleDir), false);
  } finally {
    delete adapters.findOwnedProcessIds;
    if (isOwned(handleDir)) await handle.stop().catch(() => {});
  }
});

test("pre-delete ownership proof refuses deletion while a process still references the directory", async () => {
  const adapters = {
    findOwnedProcessIds: () => [process.pid],
    killTree: async () => false
  };
  const handle = await startEmbeddedPostgres({ adapters, cleanupTimeoutMs: 1500 });
  const handleDir = path.resolve(handle.tempDir);

  try {
    // Stop this instance's own server first, with its own bounded budget: a real
    // Windows server stop can exceed the short deadline below and would otherwise
    // mask the ownership refusal this case asserts. The public stop keeps its
    // short deadline for the ownership proof only.
    assert.equal(
      await forceKillProcessTree(handle.pid, 8000),
      true,
      "the owned server must be confirmed gone before the ownership proof"
    );

    const failure = await expectRejection(() => handle.stop());
    assert.match(failure.message, /still reference/);
    assert.equal(failure.tempDirRemoved, false);
    assert.equal(fs.existsSync(handleDir), true, "the directory must survive a refused deletion");
    assert.equal(isOwned(handleDir), true, "ownership must be kept for a later retry");

    delete adapters.findOwnedProcessIds;
    delete adapters.killTree;
    await handle.stop();
    assert.equal(fs.existsSync(handleDir), false, "the retry removes the directory");
    assert.equal(isOwned(handleDir), false);
  } finally {
    delete adapters.findOwnedProcessIds;
    delete adapters.killTree;
    if (isOwned(handleDir)) await handle.stop().catch(() => {});
  }
});

test("real process enumeration reports helper failures as unknown, never as zero processes", async () => {
  const probeDir = path.join(os.tmpdir(), "dataapi-pg-test-enumeration-unknown");
  const timeoutError = Object.assign(new Error("spawnSync ETIMEDOUT"), { code: "ETIMEDOUT" });
  const failureResults = [
    {
      name: "timeout",
      result: { error: timeoutError, status: null, signal: "SIGTERM", stdout: "", stderr: "" }
    },
    {
      name: "nonzero exit",
      result: { error: null, status: 1, signal: null, stdout: "", stderr: "enumeration failed" }
    },
    {
      name: "signal termination",
      result: { error: null, status: null, signal: "SIGTERM", stdout: "", stderr: "" }
    },
    {
      name: "malformed output",
      result: {
        error: null,
        status: 0,
        signal: null,
        stdout: process.platform === "win32" ? "1234junk\r\n" : "notapid postgres -D /tmp/nowhere\n",
        stderr: ""
      }
    }
  ];

  for (const { name, result } of failureResults) {
    await withStubbedEnumeration(result, () => {
      assert.throws(
        () => findOwnedProcessIds(probeDir),
        /could not enumerate owned PostgreSQL processes/,
        `${name} must be reported as unknown instead of an empty process list`
      );
    });
  }
});

test("real process enumeration accepts a clean empty result and complete pid rows", async () => {
  const probeDir = path.resolve(path.join(os.tmpdir(), "dataapi-pg-test-enumeration-ok"));

  await withStubbedEnumeration({ error: null, status: 0, signal: null, stdout: "", stderr: "" }, () => {
    assert.deepEqual(
      findOwnedProcessIds(probeDir),
      [],
      "a clean empty helper result is a legitimate zero-process outcome"
    );
  });

  const stdout =
    process.platform === "win32"
      ? "\r\n4321\r\n9876\r\n"
      : ` 4321 /usr/lib/postgresql/16/bin/postgres -D ${probeDir.toLowerCase()}\n 777 /usr/bin/node unrelated\n`;
  const expected = process.platform === "win32" ? [4321, 9876] : [4321];
  await withStubbedEnumeration({ error: null, status: 0, signal: null, stdout, stderr: "" }, () => {
    assert.deepEqual(findOwnedProcessIds(probeDir), expected);
  });
});

test("stop keeps the directory and ownership when the real enumeration helper fails, then retries", async () => {
  const handle = await startEmbeddedPostgres();
  const handleDir = path.resolve(handle.tempDir);
  const stub = { error: null, status: 1, signal: null, stdout: "", stderr: "enumeration failed" };

  try {
    const failure = await withStubbedEnumeration(stub, () => expectRejection(() => handle.stop()));
    assert.match(failure.message, /could not enumerate owned PostgreSQL processes/);
    assert.equal(failure.tempDirRemoved, false, "an unknown enumeration result must not report removal");
    // Real ordering evidence: the directory survived, so it was not deleted
    // before a successful, complete enumeration.
    assert.equal(fs.existsSync(handleDir), true, "the directory must survive an unknown enumeration result");
    assert.equal(isOwned(handleDir), true, "ownership must be kept for a later retry");

    await handle.stop();
    assert.equal(fs.existsSync(handleDir), false, "the retry with the real helper removes the directory");
    assert.equal(isOwned(handleDir), false);
  } finally {
    if (isOwned(handleDir)) await handle.stop().catch(() => {});
  }
});
