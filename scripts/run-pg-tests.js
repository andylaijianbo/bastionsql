#!/usr/bin/env node
"use strict";

/**
 * Real PostgreSQL integration test entry point.
 *
 *   node scripts/run-pg-tests.js                     use DATAAPI_TEST_PG_URL if set, else start embedded PG
 *   node scripts/run-pg-tests.js --strict-env        never start embedded PG; fail fast when DATAAPI_TEST_PG_URL is missing
 *   node scripts/run-pg-tests.js --embedded          always start embedded PG, ignore the ambient URL
 *   node scripts/run-pg-tests.js tests/integration/pg.test.js
 *
 * Positional arguments select the test files or globs to run (default:
 * tests/integration, plus tests/store-contract when it exists). Unknown
 * `--flag` arguments are forwarded to `node --test`.
 *
 * Termination handling covers the whole run, including PostgreSQL startup:
 * a first SIGINT/SIGTERM cancels a startup in progress or stops the test child,
 * then the owned cluster is torn down before the process exits with 130/143.
 * A second signal exits immediately (documented urgent path).
 */

const fs = require("node:fs");
const path = require("node:path");
const { spawn } = require("node:child_process");
const {
  RUNNERS,
  defaultPatterns,
  enumerateTestFiles,
  resolveSelection,
  selectionArguments,
  describeSelectionFailure
} = require("./lib/test-selection");
const {
  TEST_PG_URL_ENV,
  TEST_PG_VERSION_ENV,
  applyWindowsHidePatch,
  redactPostgresUrl,
  releaseEmbeddedExitHooks,
  startEmbeddedPostgres
} = require("./lib/postgres-harness");

const REPO_ROOT = path.resolve(__dirname, "..");
const TEST_SECRET_KEY = "dataapi-integration-test-secret-key";
const EXIT_CODE_BY_SIGNAL = { SIGINT: 130, SIGTERM: 143 };

/**
 * Test-only injection so the cancellation path can be exercised on Windows,
 * where POSIX signal semantics are not available. Never set in normal runs.
 */
const INJECT_SIGNAL_ENV = "DATAAPI_PG_TEST_INJECT_SIGNAL";
const INJECT_SIGNAL_AFTER_MS_ENV = "DATAAPI_PG_TEST_INJECT_SIGNAL_AFTER_MS";
const STARTUP_TIMEOUT_ENV = "DATAAPI_PG_STARTUP_TIMEOUT_MS";

/**
 * embedded-postgres loads `async-exit-hook`; the harness removes those listeners
 * as soon as the module is imported so they cannot mask a nonzero exit code or
 * preempt our own signal handling. Kept as a final safety net for the paths that
 * import the module before the harness helper runs.
 */
function releaseNonzeroExitClobber() {
  releaseEmbeddedExitHooks();
}

/**
 * Default suites that need a real PostgreSQL connection. `tests/store-contract`
 * is included automatically once that directory exists (G1), so future
 * store-contract PG tests run through this same entry point.
 */
function defaultTestPatterns() {
  return defaultPatterns(RUNNERS.POSTGRES).filter((pattern) => {
    const directory = pattern.split("/").slice(0, 2).join("/");
    return fs.existsSync(path.join(REPO_ROOT, directory));
  });
}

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
  if (result.patterns.length === 0) result.patterns = defaultTestPatterns();
  return result;
}

/**
 * Resolves the concrete test files for this runner. Explicit arguments are
 * validated against the other database runner so a MySQL file cannot be
 * silently skipped (or run without its environment) here.
 */
function resolveRunnerSelection(patterns, explicit) {
  const files = enumerateTestFiles(REPO_ROOT);
  return resolveSelection({ runner: RUNNERS.POSTGRES, patterns: explicit ? patterns : [], files });
}

/**
 * Single source of truth for termination. Registered before any resource is
 * created so a signal during PostgreSQL startup is honoured too. Only resources
 * owned by this run are touched.
 */
function createShutdownController() {
  const state = { signal: null, instance: null, child: null };

  const onSignal = (signal) => () => {
    if (state.signal) {
      // Second signal: do not block the user any longer.
      console.error(`[pg-test] second ${signal} received; exiting immediately`);
      process.exit(EXIT_CODE_BY_SIGNAL[signal] || 1);
    }
    state.signal = signal;
    console.error(`[pg-test] ${signal} received; cleaning up owned resources`);
    if (state.child) state.child.kill(signal);
  };

  const handlers = { SIGINT: onSignal("SIGINT"), SIGTERM: onSignal("SIGTERM") };
  process.on("SIGINT", handlers.SIGINT);
  process.on("SIGTERM", handlers.SIGTERM);

  return {
    get signal() {
      return state.signal;
    },
    get exitCode() {
      return state.signal ? EXIT_CODE_BY_SIGNAL[state.signal] || 1 : null;
    },
    get instance() {
      return state.instance;
    },
    shouldCancel: () => state.signal !== null,
    attachInstance(instance) {
      state.instance = instance;
    },
    attachChild(child) {
      state.child = child;
      if (state.signal) child.kill(state.signal);
    },
    detachChild() {
      state.child = null;
    },
    dispose() {
      process.removeListener("SIGINT", handlers.SIGINT);
      process.removeListener("SIGTERM", handlers.SIGTERM);
    },
    /** Test-only: simulate a signal arriving while startup runs. */
    injectForTest() {
      const signal = process.env[INJECT_SIGNAL_ENV];
      if (signal !== "SIGINT" && signal !== "SIGTERM") return;
      const afterMs = Number.parseInt(process.env[INJECT_SIGNAL_AFTER_MS_ENV] || "0", 10);
      const timer = setTimeout(handlers[signal], Number.isFinite(afterMs) ? afterMs : 0);
      timer.unref();
    }
  };
}

function runNodeTest(shutdown, patterns, nodeArgs, env) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ["--test", ...nodeArgs, ...patterns], {
      cwd: REPO_ROOT,
      env,
      stdio: "inherit",
      windowsHide: true
    });
    shutdown.attachChild(child);

    const settle = (code) => {
      shutdown.detachChild();
      resolve(code);
    };

    child.on("close", (code, signal) => {
      if (shutdown.signal) settle(shutdown.exitCode || 1);
      else if (signal) settle(1);
      else settle(code === null ? 1 : code);
    });
    child.on("error", (error) => {
      console.error(`[pg-test] failed to start node --test: ${error.message}`);
      settle(1);
    });
  });
}

async function main() {
  applyWindowsHidePatch();
  const shutdown = createShutdownController();
  const { strictEnv, forceEmbedded, explicit, patterns, nodeArgs } = parseArgs(process.argv.slice(2));
  const selection = resolveRunnerSelection(patterns, explicit);
  if (!selection.ok) {
    console.error(`[pg-test] ${describeSelectionFailure(selection)}`);
    process.exitCode = 1;
    return;
  }
  const ambientUrl = process.env[TEST_PG_URL_ENV];

  try {
    if (strictEnv && !ambientUrl) {
      console.error(
        [
          `[pg-test] ${TEST_PG_URL_ENV} is not configured.`,
          "  This entry point requires an existing PostgreSQL instance and never starts one.",
          "  Run `npm run test:postgres` for a self-contained embedded PostgreSQL run,",
          "  or export a connection url, e.g. postgresql://user:<password>@127.0.0.1:5432/postgres."
        ].join("\n")
      );
      process.exitCode = 1;
      return;
    }

    const env = {
      ...process.env,
      NODE_ENV: process.env.NODE_ENV || "test",
      DATAAPI_SECRET_KEY: process.env.DATAAPI_SECRET_KEY || TEST_SECRET_KEY
    };

    if (forceEmbedded || !ambientUrl) {
      shutdown.injectForTest();
      const startupTimeoutMs = process.env[STARTUP_TIMEOUT_ENV]
        ? Number.parseInt(process.env[STARTUP_TIMEOUT_ENV], 10)
        : undefined;
      const instance = await startEmbeddedPostgres({ shouldCancel: shutdown.shouldCancel, startupTimeoutMs });
      shutdown.attachInstance(instance);

      if (shutdown.signal) {
        const removed = await instance
          .stop()
          .then(() => true)
          .catch(() => false);
        console.error(
          `[pg-test] cancelled during/after startup (${shutdown.signal}); temp dir ` +
            `${removed ? "removed" : "kept"}: ${instance.tempDir}`
        );
        process.exitCode = shutdown.exitCode || 1;
        return;
      }

      env[TEST_PG_URL_ENV] = instance.url;
      env[TEST_PG_VERSION_ENV] = instance.versionNumber;
      console.log(
        `[pg-test] embedded PostgreSQL ${instance.versionNumber} listening on ${instance.host}:${instance.port} ` +
          `(database ${instance.database}, user ${instance.user}); ${TEST_PG_URL_ENV} exported ` +
          `(password redacted: ${instance.redactedUrl})`
      );
    } else {
      console.log(`[pg-test] using existing ${TEST_PG_URL_ENV}: ${redactPostgresUrl(ambientUrl)}`);
    }

    if (shutdown.signal) {
      process.exitCode = shutdown.exitCode || 1;
      return;
    }

    process.exitCode = await runNodeTest(shutdown, selectionArguments(selection), nodeArgs, env);
  } catch (error) {
    if (error && error.cancelled) {
      console.error(
        `[pg-test] startup cancelled by ${shutdown.signal || "a termination request"}; temp dir ` +
          `${error.tempDirRemoved ? "removed" : "kept"}: ${error.tempDir}`
      );
      process.exitCode = shutdown.exitCode || 1;
    } else if (error && (error.probeTimeout || error.startupTimeout)) {
      const limit = error.probeTimeout ? "probe limit" : "startup deadline";
      console.error(
        `[pg-test] ${limit} exceeded; temp dir ${error.tempDirRemoved ? "removed" : "kept"}: ${error.tempDir}\n${error.message}`
      );
      process.exitCode = shutdown.exitCode || 1;
    } else {
      throw error;
    }
  } finally {
    const instance = shutdown.instance;
    if (instance) {
      try {
        await instance.stop();
        if (!shutdown.signal) console.log("[pg-test] embedded PostgreSQL stopped and temporary data removed");
      } catch (error) {
        console.error(`[pg-test] failed to stop embedded PostgreSQL cleanly: ${error.message}`);
        if (!process.exitCode) process.exitCode = 1;
      }
    }
    if (shutdown.signal && !process.exitCode) process.exitCode = shutdown.exitCode || 1;
    releaseNonzeroExitClobber();
    shutdown.dispose();
  }
}

if (require.main === module) {
  main().catch((error) => {
    console.error(`[pg-test] ${error && error.stack ? error.stack : error}`);
    process.exitCode = process.exitCode || 1;
    releaseNonzeroExitClobber();
  });
}

module.exports = {
  defaultTestPatterns,
  parseArgs,
  resolveRunnerSelection
};
