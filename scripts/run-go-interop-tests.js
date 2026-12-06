#!/usr/bin/env node
"use strict";

const { spawnSync, spawn } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");

const rootDir = path.resolve(__dirname, "..");
const binName = process.platform === "win32" ? "bastionsql.exe" : "bastionsql";
const distDir = path.join(rootDir, "dist");
const binPath = path.join(distDir, binName);
const port = process.env.BASTION_E2E_PORT || "4188";
const baseURL = `http://127.0.0.1:${port}`;

function runStep(label, cmd, args, cwd, extraEnv = {}) {
  console.log(`\n[interop] === ${label} ===`);
  const res = spawnSync(cmd, args, {
    cwd: cwd || rootDir,
    stdio: "inherit",
    env: { ...process.env, ...extraEnv },
  });
  if (res.status !== 0) {
    throw new Error(`${label} failed with exit code ${res.status}`);
  }
}

async function waitForReadyz(url) {
  for (let i = 0; i < 60; i++) {
    await new Promise((r) => setTimeout(r, 250));
    try {
      const res = await fetch(`${url}/readyz`);
      if (res.ok) return;
    } catch {
      // retry
    }
  }
  throw new Error(`Timed out waiting for ${url}/readyz`);
}

async function main() {
  fs.mkdirSync(distDir, { recursive: true });
  const goExe = process.platform === "win32" && fs.existsSync("C:\\Users\\admin\\sdk\\go\\bin\\go.exe")
    ? "C:\\Users\\admin\\sdk\\go\\bin\\go.exe"
    : "go";

  runStep("Build Go standalone binary", goExe, [
    "build", "-trimpath", "-ldflags=-s -w", "-o", binPath, "./cmd/bastionsql",
  ], rootDir, { CGO_ENABLED: "0" });

  console.log(`[interop] Starting ${binName} demo on port ${port}...`);
  const child = spawn(binPath, ["demo", "--port", String(port)], {
    cwd: rootDir,
    stdio: ["ignore", "pipe", "pipe"],
    env: process.env,
  });

  child.stdout.on("data", (d) => process.stdout.write(`[demo] ${d}`));
  child.stderr.on("data", (d) => process.stderr.write(`[demo:err] ${d}`));

  try {
    await waitForReadyz(baseURL);

    // 1. Official Node MCP SDK interop
    runStep("Official Node @modelcontextprotocol/sdk interop", "node", [
      path.join(rootDir, "tests", "interop", "node", "mcp-interop.mjs"),
    ], rootDir, { BASTION_BASE_URL: baseURL });

    // 2. Official Python mcp SDK interop
    const pyExe = process.platform === "win32"
      ? path.join(rootDir, "tests", "interop", "python", ".venv", "Scripts", "python.exe")
      : path.join(rootDir, "tests", "interop", "python", ".venv", "bin", "python");
    if (!fs.existsSync(pyExe)) {
      throw new Error(`Python venv interpreter missing at ${pyExe}. Run setup first.`);
    }
    runStep("Official Python mcp SDK interop", pyExe, [
      path.join(rootDir, "tests", "interop", "python", "test_mcp_interop.py"),
    ], rootDir, { BASTION_BASE_URL: baseURL });

    // 3. Full Bilingual Playwright E2E
    runStep("Playwright Full Bilingual E2E", "node", [
      path.join(rootDir, "tests", "e2e-go", "workbench.spec.mjs"),
    ], rootDir, {
      BASTION_BASE_URL: baseURL,
      BASTION_SAVE_SCREENSHOTS: process.env.BASTION_SAVE_SCREENSHOTS || "1",
    });

    console.log("\n[interop] ALL INTEROP & E2E GATES PASSED!");
  } finally {
    child.kill("SIGTERM");
    await new Promise((r) => setTimeout(r, 400));
    if (!child.killed) child.kill("SIGKILL");
    fs.rmSync(distDir, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error("[interop] ERROR:", err);
  process.exit(1);
});
