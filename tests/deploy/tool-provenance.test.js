"use strict";

// Every isolated tool under tools/ is pinned, lockfiled and audited.
//
// The supply-chain run scans a tool only when it owns both a package.json and a
// package-lock.json; a tool missing the lock is reported as "not a scanned
// package" rather than as a failure. That is the right behaviour for the
// scanner (it never claims coverage it did not perform) but the wrong outcome
// for this repository: a dependency introduced for a test would ship unaudited
// and nobody would notice. This suite turns that silence into a failure.
//
// It also pins the tools' own rules, which are what make them evidence rather
// than helpers: a tool states an exact version (no range), and a tool that
// downloads a binary states a checksum for every asset it can select.

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const REPO = path.resolve(__dirname, "..", "..");
const TOOLS = path.join(REPO, "tools");

function toolDirectories() {
  return fs
    .readdirSync(TOOLS, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();
}

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, "utf8"));
}

test("every tool is a real package: manifest, lockfile and an isolated install", () => {
  const tools = toolDirectories();
  // The tools this repository actually relies on. A new one must be added here
  // deliberately, not appear as a side effect.
  assert.deepEqual(tools, ["dockerfile", "helm", "ldap-directory", "mcp-client", "mcp-python-client", "openapi-validator"]);
  for (const tool of tools) {
    const directory = path.join(TOOLS, tool);
    const manifestPath = path.join(directory, "package.json");
    if (tool === "mcp-python-client") {
      // The Python tool is pinned by requirements.txt, not npm; its lock is the
      // pin itself.
      assert.ok(fs.existsSync(path.join(directory, "requirements.txt")), "the Python client must pin its requirement");
      assert.equal(fs.existsSync(manifestPath), false, "the Python client is not an npm package");
      continue;
    }
    // `helm` downloads a binary and owns no dependencies: its pin is the
    // version and checksum constants in install.js, checked by helm-render.
    if (tool === "helm") {
      assert.ok(fs.existsSync(path.join(directory, "install.js")), "helm must be installed by its own script");
      assert.equal(fs.existsSync(manifestPath), false, "helm is a binary download, not an npm package");
      continue;
    }
    assert.ok(fs.existsSync(manifestPath), `${tool} has no package.json`);
    assert.ok(fs.existsSync(path.join(directory, "package-lock.json")), `${tool} has no package-lock.json, so the supply-chain run cannot scan it`);
    assert.ok(fs.existsSync(path.join(directory, "install.js")), `${tool} must be installed by its own script`);
    // A tool that does not say what it is, how it is pinned and what it is not
    // becomes an unexplained dependency the first time someone audits it.
    assert.ok(fs.existsSync(path.join(directory, "README.md")), `${tool} must document what it is and how it is pinned`);
    const manifest = readJson(manifestPath);
    const dependencies = { ...manifest.dependencies, ...manifest.devDependencies };
    assert.ok(Object.keys(dependencies).length > 0, `${tool} pins no dependency`);
    for (const [name, version] of Object.entries(dependencies)) {
      // An exact version is what makes "the audited thing" the same as "the
      // thing that runs"; a range would let a fresh install change it.
      assert.match(version, /^\d+\.\d+\.\d+$/, `${tool} must pin ${name} to an exact version, not ${version}`);
    }
    // And the lock agrees with the manifest, which is what `npm ci` enforces.
    const lock = readJson(path.join(directory, "package-lock.json"));
    for (const name of Object.keys(dependencies)) {
      const entry = lock.packages[`node_modules/${name}`];
      assert.ok(entry, `${tool}'s lock has no entry for ${name}`);
      assert.equal(entry.version, dependencies[name], `${tool}'s lock pins ${name} at a different version than its manifest`);
    }
  }
});

test("the downloaded Helm release is pinned by version and by checksum for every asset", () => {
  const installer = fs.readFileSync(path.join(TOOLS, "helm", "install.js"), "utf8");
  const { HELM_VERSION, HELM_ASSETS } = require(path.join(TOOLS, "helm", "install.js"));
  assert.match(HELM_VERSION, /^\d+\.\d+\.\d+$/);
  const assets = Object.values(HELM_ASSETS);
  assert.ok(assets.length >= 4, "the installer must cover the platforms it can run on");
  for (const asset of assets) {
    assert.match(asset.sha256, /^[0-9a-f]{64}$/);
    assert.ok(["tar.gz", "zip"].includes(asset.extension));
  }
  // The checksum is checked before anything is extracted, and a mismatch
  // discards the download rather than warning.
  assert.match(installer, /checksum mismatch/);
  assert.match(installer, /fs\.rmSync\(archive, \{ force: true \}\)/);
  // Nothing is installed globally: the binary lands inside the tool directory,
  // and the installer never writes outside it or uses a global install.
  assert.match(installer, /const BIN = path\.join\(directory, "bin"\)/);
  assert.doesNotMatch(installer, /\/usr\/local|Program Files|npm install -g/);
  // The tests invoke it by absolute path, so PATH never decides which helm runs.
  const suite = fs.readFileSync(path.join(REPO, "tests", "deploy", "helm-render.test.js"), "utf8");
  assert.match(suite, /execFileSync\(helmBinary\(\)/);
});

test("the in-process LDAP directory is a pinned tool, not a project dependency", () => {
  const project = readJson(path.join(REPO, "package.json"));
  const all = { ...project.dependencies, ...project.devDependencies };
  for (const name of ["ldapjs-promise", "ldapjs", "dockerfile-ast"]) {
    assert.equal(all[name], undefined, `${name} must stay in its isolated tool, not the project's dependencies`);
  }
  const fixture = fs.readFileSync(path.join(REPO, "tests", "fixtures", "ldap", "in-process-directory.js"), "utf8");
  // It loads the tool by path: a resolution from the project's own node_modules
  // would make the test pass with the wrong implementation installed.
  assert.match(fixture, /path\.join\(TOOL, "node_modules", "ldapjs-promise"\)/);
  assert.match(fixture, /node tools\/ldap-directory\/install\.js/);
});
