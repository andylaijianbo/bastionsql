#!/usr/bin/env node
"use strict";

// Installs the pinned official MCP client from its own lockfile. `npm ci`
// rather than `npm install`: the latter may rewrite the lockfile, so the
// version the interop tests run would not be the version the supply-chain scan
// audited. This never touches the project's own package.json or lockfile.

const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");

const directory = __dirname;
const npm = process.platform === "win32" ? "npm.cmd" : "npm";

execFileSync(npm, ["ci", "--no-audit", "--no-fund"], {
  cwd: directory,
  stdio: "inherit",
  // A .cmd shim needs a shell on Windows; the command and arguments are fixed.
  shell: process.platform === "win32"
});

const manifest = JSON.parse(
  fs.readFileSync(path.join(directory, "node_modules", "@modelcontextprotocol", "client", "package.json"), "utf8")
);
console.log(`@modelcontextprotocol/client@${manifest.version} installed in ${directory}`);
