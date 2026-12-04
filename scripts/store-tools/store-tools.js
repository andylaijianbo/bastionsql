#!/usr/bin/env node
"use strict";

/**
 * store-tools: migrate a read-only SQLite store into an empty PostgreSQL store,
 * or back up / restore a real PostgreSQL database.
 *
 *   node scripts/store-tools/store-tools.js migrate --sqlite <file> \
 *     --target-env <ENV> --target-key-env <ENV> [--source-key-env <ENV>] \
 *     [--schema <name>] [--snapshot-out <file>] [--total-timeout-ms <n>] [--json]
 *   node scripts/store-tools/store-tools.js backup  --database-env <ENV> --out <file> [--json]
 *   node scripts/store-tools/store-tools.js restore --database-env <ENV> --in  <file> [--json]
 *
 * Rules that hold for every command:
 *   - connection strings and keys are referenced by environment variable NAME
 *     only; neither the value nor any password is printed, and neither reaches
 *     an argv of a spawned process as a secret (pg_dump receives the password
 *     only through PGPASSWORD);
 *   - exactly one total operation budget covers every step; a step is clamped to
 *     what is left, and an expired budget stops the operation;
 *   - SIGINT/SIGTERM cancel the current operation, wind it down and exit
 *     nonzero. An operation that already committed may have taken effect, and
 *     that is reported instead of being hidden.
 */

const fs = require("node:fs");
const { StoreToolError, createOperationDeadline, redactText } = require("./lib/support");
const { formatSummary, runCommand } = require("./lib/commands");

const COMMANDS = ["migrate", "backup", "restore"];

const USAGE = [
  "Usage:",
  "  store-tools migrate --sqlite <file> --target-env <ENV> --target-key-env <ENV>",
  "                      [--source-key-env <ENV>] [--schema <name>] [--snapshot-out <file>]",
  "                      [--total-timeout-ms <n>] [--max-records <n>] [--max-bytes <n>]",
  "                      [--close-grace-ms <n>] [--json]",
  "  store-tools backup  --database-env <ENV> --out <file> [--cache-dir <dir>]",
  "                      [--pg-dump <path> --pg-restore <path>] [--total-timeout-ms <n>]",
  "                      [--close-grace-ms <n>] [--json]",
  "  store-tools restore --database-env <ENV> --in <file> [--cache-dir <dir>]",
  "                      [--pg-dump <path> --pg-restore <path>] [--total-timeout-ms <n>]",
  "                      [--close-grace-ms <n>] [--json]"
].join("\n");

function write(stream, text) {
  fs.writeSync(stream.fd, `${text}\n`);
}

async function main(argv, options = {}) {
  const env = options.env || process.env;
  const stdout = options.stdout || process.stdout;
  const stderr = options.stderr || process.stderr;
  const rawCommand = argv[0];
  // An arbitrary first argument (a pasted URL, token or path) is never echoed;
  // only one of this tool's own command names is reported.
  const command = COMMANDS.includes(rawCommand) ? rawCommand : null;
  const rest = argv.slice(1);
  const json = rest.some((arg) => arg === "--json" || String(arg).startsWith("--json="));

  const secrets = [];
  const state = { cancelledBy: null };
  const onSignal = (name) => () => {
    if (!state.cancelledBy) state.cancelledBy = name;
  };
  const onSigint = onSignal("SIGINT");
  const onSigterm = onSignal("SIGTERM");
  process.once("SIGINT", onSigint);
  process.once("SIGTERM", onSigterm);

  const ctx = {
    env,
    secrets,
    shouldCancel: () => state.cancelledBy !== null,
    cancelledBy: () => state.cancelledBy,
    log: (line) => write(stderr, redactText(line, secrets)),
    createDeadline: (totalTimeoutMs) => createOperationDeadline(totalTimeoutMs, `store-tools ${command || "operation"}`),
    /**
     * Every new side effect funnels through here: a cancellation that arrived
     * since the last check stops the operation before it starts something new,
     * and the single operation budget is re-asserted at the same time.
     */
    assertAlive: (phase) => {
      if (state.cancelledBy) {
        throw new StoreToolError(`the operation was cancelled by ${state.cancelledBy}`, {
          code: "STORE_TOOL_CANCELLED",
          cancelled: true
        });
      }
      if (ctx.deadline) ctx.deadline.assertAlive(phase);
    },
    deadline: null
  };

  let result = null;
  let failure = null;
  try {
    if (rawCommand === undefined) {
      throw new StoreToolError(`A command is required.\n${USAGE}`, { code: "STORE_TOOL_USAGE", usage: true });
    }
    if (rawCommand === "help" || rawCommand === "--help") {
      write(stdout, USAGE);
      return { exitCode: 0 };
    }
    result = await runCommand(rawCommand, rest, ctx);
  } catch (error) {
    failure = error instanceof Error ? error : new StoreToolError(String(error));
  } finally {
    process.removeListener("SIGINT", onSigint);
    process.removeListener("SIGTERM", onSigterm);
  }

  if (failure) {
    const cancelled = Boolean(failure.cancelled) || state.cancelledBy !== null;
    const code = failure.usage ? 2 : cancelled ? (state.cancelledBy === "SIGTERM" ? 143 : 130) : 1;
    const message = redactText(failure.message || "store-tools failed", secrets);
    const safeName = command || "unknown";
    if (json) {
      write(
        stdout,
        JSON.stringify({
          command: command,
          ok: false,
          code: failure.code || "STORE_TOOL_FAILED",
          timedOut: Boolean(failure.timedOut),
          cancelled,
          closeUnconfirmed: Boolean(failure.closeUnconfirmed),
          cleanupFailed: Boolean(failure.cleanupFailed),
          published: Boolean(failure.published),
          openTempDir: failure.openTempDir || (failure.cleanup && !failure.cleanup.removed ? failure.cleanup.tempDir : null) || null,
          message
        })
      );
    } else {
      write(stderr, `store-tools ${safeName} failed: ${failure.code || "STORE_TOOL_FAILED"}: ${message}`);
      const openDir = failure.openTempDir || (failure.cleanup && !failure.cleanup.removed ? failure.cleanup.tempDir : null);
      if (openDir) write(stderr, `store-tools: a private directory was kept for inspection: ${openDir}`);
      if (failure.usage) write(stderr, USAGE);
    }
    if (state.cancelledBy) {
      write(stderr, `store-tools: cancelled by ${state.cancelledBy}; any operation that already committed may have taken effect.`);
    }
    return { exitCode: code };
  }

  if (json) write(stdout, JSON.stringify(result));
  else write(stdout, formatSummary(result));
  return { exitCode: 0 };
}

if (require.main === module) {
  main(process.argv.slice(2))
    .then(({ exitCode }) => {
      // No owned child or third-party request is left running: every child is
      // either confirmed closed or reported as unconfirmed, so the process ends
      // naturally after the recorded exit code.
      process.exitCode = exitCode;
    })
    .catch((error) => {
      write(process.stderr, `store-tools failed: ${error && error.message ? error.message : String(error)}`);
      process.exitCode = 1;
    });
}

module.exports = { USAGE, main };
