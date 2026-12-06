#!/usr/bin/env node
"use strict";

const path = require("node:path");
const { spawn } = require("node:child_process");
const {
  applyWindowsHidePatch,
  releaseEmbeddedExitHooks,
  startEmbeddedPostgres,
} = require("./lib/postgres-harness");
const {
  redactMysqlUrl,
  startEmbeddedMysql,
} = require("./lib/mysql-harness");

const REPO_ROOT = path.resolve(__dirname, "..");

function runGoTest(args, extraEnv) {
  return new Promise((resolve, reject) => {
    const goExe = process.platform === "win32" ? "C:\\Users\\admin\\sdk\\go\\bin\\go.exe" : "go";
    const env = {
      ...process.env,
      ...extraEnv,
      CGO_ENABLED: "0",
    };
    const child = spawn(goExe, ["test", "-v", "-count=1", ...args], {
      cwd: REPO_ROOT,
      env,
      stdio: "inherit",
      windowsHide: true,
    });
    child.once("error", reject);
    child.once("exit", (code, signal) => {
      if (code === 0) resolve();
      else reject(new Error(`go test failed with code=${code} signal=${signal || "none"}`));
    });
  });
}

async function main() {
  applyWindowsHidePatch();
  releaseEmbeddedExitHooks();

  const pkgs = process.argv.slice(2);
  const targets = pkgs.length > 0 ? pkgs : ["./internal/store/postgres/...", "./internal/engine/..."];

  let pgCluster = null;
  let mysqlCluster = null;

  try {
    console.log("[run-go-db-tests] Starting embedded PostgreSQL 16...");
    pgCluster = await startEmbeddedPostgres();
    console.log(`[run-go-db-tests] PostgreSQL ready (${pgCluster.version}) at ${pgCluster.redactedUrl}`);

    console.log("[run-go-db-tests] Starting embedded MySQL 8.4...");
    mysqlCluster = await startEmbeddedMysql();
    console.log(`[run-go-db-tests] MySQL ready (${mysqlCluster.version}) at ${redactMysqlUrl(mysqlCluster.url)}`);

    await runGoTest(targets, {
      BASTION_TEST_PG_URL: pgCluster.url,
      BASTION_TEST_MYSQL_URL: mysqlCluster.url,
    });
  } finally {
    if (mysqlCluster) {
      await mysqlCluster.stop().catch((e) => console.error("[run-go-db-tests] MySQL stop error:", e));
    }
    if (pgCluster) {
      await pgCluster.stop().catch((e) => console.error("[run-go-db-tests] PG stop error:", e));
    }
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
