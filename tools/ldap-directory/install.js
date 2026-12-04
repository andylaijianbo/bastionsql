#!/usr/bin/env node
"use strict";

// Installs the isolated in-process directory from its own lockfile. This is the
// exact step a clean CI job should run before the real-bind suite; it never
// touches the project's own package.json or lockfile.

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

const manifest = JSON.parse(fs.readFileSync(path.join(directory, "node_modules", "ldapjs-promise", "package.json"), "utf8"));
console.log(`ldapjs-promise@${manifest.version} installed in ${directory}`);
