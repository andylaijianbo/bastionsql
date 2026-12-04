#!/usr/bin/env node
"use strict";

/**
 * Real MySQL test entry point.
 *
 *   node scripts/run-mysql-tests.js                  use DATAAPI_TEST_MYSQL_URL if set, else prepare a local server
 *   node scripts/run-mysql-tests.js --strict-env     never start a server; fail fast when the URL is missing
 *   node scripts/run-mysql-tests.js --embedded       always prepare a local server, ignore the ambient URL
 *   node scripts/run-mysql-tests.js tests/mysql-harness/mysql-harness-lifecycle.test.js
 *
 * The local server is prepared from the official MySQL Windows ZIP into an
 * ignored workspace cache (no installer, no Windows service, no PATH change) and
 * runs from a temporary data directory on a dynamic loopback port.
 *
 * Signal handling covers the whole run: the bridge is installed before the
 * download/prepare/start phases and its flag feeds `shouldCancel`, so a signal
 * during preparation aborts at the next phase boundary and unwinds through the
 * same cleanup path as any other failure.
 *
 * Test hook: setting DATAAPI_TEST_MYSQL_SIGNAL_AFTER_MS makes this process emit
 * DATAAPI_TEST_MYSQL_SIGNAL (default SIGTERM) to itself after that delay, which
 * exercises the identical handler path on platforms that cannot deliver a real
 * signal to a child process.
 */

const path = require("node:path");
const { spawn } = require("node:child_process");
const {
  TEST_MYSQL_URL_ENV,
  TEST_MYSQL_VERSION_ENV,
  TEST_MYSQL_HARNESS_ENV,
  ensureMysqlBinaries,
  redactMysqlUrl,
  startEmbeddedMysql
} = require("./lib/mysql-harness");

const REPO_ROOT = path.resolve(__dirname, "..");
const {
  RUNNERS,
  defaultPatterns,
  enumerateTestFiles,
  resolveSelection,
  selectionArguments,
  describeSelectionFailure
} = require("./lib/test-selection");

const DEFAULT_PATTERNS = defaultPatterns(RUNNERS.MYSQL);
const EXIT_CODE_BY_SIGNAL = { SIGINT: 130, SIGTERM: 143 };

function parseArgs(argv) {
  const result = { strictEnv: false, forceEmbedded: false, explicit: false, patterns: [], nodeArgs: [] };
  for (const arg of argv) {
    if (arg === "--strict-env") result.strictEnv = true;
    else if (arg === "--embedded") result.forceEmbedded = true;
    else if (arg.startsWith("--")) result.nodeArgs.push(arg);
    else {
      result.explicit = true;
      result.patterns.push(arg);
    }
  }
  if (result.patterns.length === 0) result.patterns = DEFAULT_PATTERNS;
  return result;
}

/** Resolves the concrete test files for the MySQL runner. */
function resolveRunnerSelection(patterns, explicit) {
  const files = enumerateTestFiles(REPO_ROOT);
  return resolveSelection({ runner: RUNNERS.MYSQL, patterns: explicit ? patterns : [], files });
}

function createSignalBridge() {
  let child = null;
  let requestedSignal = null;
  const handle = (signal) => () => {
    requestedSignal = signal;
    if (child) child.kill(signal);
  };
  const handlers = { SIGINT: handle("SIGINT"), SIGTERM: handle("SIGTERM") };
  process.once("SIGINT", handlers.SIGINT);
  process.once("SIGTERM", handlers.SIGTERM);
  return {
    attach(target) {
      child = target;
      if (requestedSignal) child.kill(requestedSignal);
    },
    dispose() {
      process.removeListener("SIGINT", handlers.SIGINT);
      process.removeListener("SIGTERM", handlers.SIGTERM);
      child = null;
    },
    get requestedSignal() {
      return requestedSignal;
    }
  };
}

function runNodeTest(patterns, nodeArgs, env, bridge) {
  const signals = bridge || createSignalBridge();
  const ownsBridge = !bridge;
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ["--test", ...nodeArgs, ...patterns], {
      cwd: REPO_ROOT,
      env,
      stdio: "inherit",
      windowsHide: true
    });
    signals.attach(child);
    const settle = (code) => {
      if (ownsBridge) signals.dispose();
      resolve(code);
    };
    child.on("close", (code, signal) => {
      if (signals.requestedSignal) settle(EXIT_CODE_BY_SIGNAL[signals.requestedSignal] || 1);
      else if (signal) settle(1);
      else settle(code === null ? 1 : code);
    });
    child.on("error", (error) => {
      console.error(`[mysql-test] failed to start node --test: ${error.message}`);
      settle(1);
    });
  });
}

function describeVerification(binaries) {
  return [
    `[mysql-test] source            ${binaries.sourceUrl}`,
    `[mysql-test] archive           ${binaries.zipBytes} bytes`,
    `[mysql-test] vendor md5        ${binaries.officialMd5} (${binaries.md5Url})`,
    `[mysql-test] local md5         ${binaries.zipMd5}`,
    `[mysql-test] local sha256      ${binaries.zipSha256}`,
    `[mysql-test] signature         ${binaries.signature.status}` +
      (binaries.signature.issuer
        ? ` (${binaries.signature.issuer.fingerprint || binaries.signature.issuer.keyId}, ${binaries.signature.issuer.source})`
        : ""),
    binaries.signature.detail ? `[mysql-test] signature note    ${binaries.signature.detail}` : null
  ]
    .filter(Boolean)
    .join("\n");
}

/** Test hook: emit the configured signal inside this process after a delay. */
function installSelfSignalHook() {
  const name = process.env.DATAAPI_TEST_MYSQL_SIGNAL || "SIGTERM";
  const afterMs = Number.parseInt(process.env.DATAAPI_TEST_MYSQL_SIGNAL_AFTER_MS || "", 10);
  if (!Number.isInteger(afterMs) || afterMs <= 0) return;
  const timer = setTimeout(() => process.emit(name), afterMs);
  if (timer && typeof timer.unref === "function") timer.unref();
}

async function main() {
  const { strictEnv, forceEmbedded, explicit, patterns, nodeArgs } = parseArgs(process.argv.slice(2));
  const selection = resolveRunnerSelection(patterns, explicit);
  if (!selection.ok) {
    console.error(`[mysql-test] ${describeSelectionFailure(selection)}`);
    process.exitCode = 1;
    return;
  }
  const ambientUrl = process.env[TEST_MYSQL_URL_ENV];
  // The bridge is installed first so download / prepare / start are covered too.
  const bridge = createSignalBridge();
  installSelfSignalHook();
  const shouldCancel = () => bridge.requestedSignal !== null;

  if (strictEnv && !ambientUrl) {
    bridge.dispose();
    console.error(
      [
        `[mysql-test] ${TEST_MYSQL_URL_ENV} is not configured.`,
        "  This entry point requires an existing MySQL service and never prepares one.",
        "  Run `node scripts/run-mysql-tests.js` for a self-contained local server,",
        "  or export a connection url, e.g. mysql://testuser:<password>@127.0.0.1:3306/dataapi_test."
      ].join("\n")
    );
    process.exitCode = 1;
    return;
  }

  const env = {
    ...process.env,
    NODE_ENV: process.env.NODE_ENV || "test",
    [TEST_MYSQL_HARNESS_ENV]: "1"
  };

  let instance = null;
  try {
    if (forceEmbedded || !ambientUrl) {
      const binaries = await ensureMysqlBinaries({ shouldCancel });
      console.log(describeVerification(binaries));
      instance = await startEmbeddedMysql({ shouldCancel });
      env[TEST_MYSQL_URL_ENV] = instance.url;
      env[TEST_MYSQL_VERSION_ENV] = instance.version;
      console.log(
        `[mysql-test] embedded MySQL ${instance.version} listening on ${instance.host}:${instance.port} ` +
          `(database ${instance.database}, user ${instance.user}); ${TEST_MYSQL_URL_ENV} exported ` +
          `(password redacted: ${instance.redactedUrl})`
      );
    } else {
      console.log(`[mysql-test] using existing ${TEST_MYSQL_URL_ENV}: ${redactMysqlUrl(ambientUrl)}`);
    }

    process.exitCode = await runNodeTest(selectionArguments(selection), nodeArgs, env, bridge);
  } catch (error) {
    if (error && error.cancelled) {
      // A signal arrived during preparation: report the signal exit code rather
      // than an internal error.
      process.exitCode = EXIT_CODE_BY_SIGNAL[bridge.requestedSignal] || 130;
    } else {
      console.error(`[mysql-test] ${error && error.message ? error.message : error}`);
      process.exitCode = process.exitCode || 1;
    }
  } finally {
    const requestedSignal = bridge.requestedSignal;
    bridge.dispose();
    if (instance) {
      try {
        const stop = await instance.stop();
        console.log(
          `[mysql-test] local MySQL stopped (graceful=${stop.graceful}, forcedKill=${stop.forcedKill}, ` +
            `dataDirectoryRemoved=${stop.removed}) and its temporary data removed`
        );
      } catch (error) {
        console.error(`[mysql-test] failed to stop the local MySQL cleanly: ${error.message}`);
        if (!process.exitCode) process.exitCode = 1;
      }
    }
    if (requestedSignal && !process.exitCode) {
      process.exitCode = EXIT_CODE_BY_SIGNAL[requestedSignal] || 1;
    }
  }
}

if (require.main === module) {
  main().catch((error) => {
    console.error(`[mysql-test] ${error && error.message ? error.message : error}`);
    process.exitCode = process.exitCode || 1;
  });
}

module.exports = {
  parseArgs,
  createSignalBridge,
  describeVerification,
  runNodeTest,
  installSelfSignalHook,
  resolveRunnerSelection
};
